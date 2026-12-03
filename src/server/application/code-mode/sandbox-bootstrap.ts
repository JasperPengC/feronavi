/** Runs only inside QuickJS. Capture JSON/descriptor helpers before untrusted code. */
export const SANDBOX_BOOTSTRAP = `(() => {
  const host = globalThis.__codeHost;
  delete globalThis.__codeHost;
  const stringify = JSON.stringify, parse = JSON.parse;
  const keys = Object.keys, descriptor = Object.getOwnPropertyDescriptor;
  const symbols = Object.getOwnPropertySymbols, prototype = Object.getPrototypeOf;
  const plain = Object.prototype, isArray = Array.isArray, finite = Number.isFinite;
  const create = Object.create, freeze = Object.freeze;
  const ProxyValue = Proxy, WeakMapValue = WeakMap, SetValue = Set;
  const get = Reflect.get, define = Reflect.defineProperty, has = Reflect.has, own = Object.hasOwn;
  const fail = code => { const e = new Error(code); e.code = code; throw e; };
  const byteLength = text => {
    let n=0;
    for(let i=0;i<text.length;i++) {
      const c=text.charCodeAt(i);
      if(c<128) n++; else if(c<2048) n+=2;
      else if(c>=0xd800 && c<=0xdbff && text.charCodeAt(i+1)>=0xdc00 && text.charCodeAt(i+1)<=0xdfff) {n+=4;i++;}
      else n+=3;
    }
    return n;
  };
  const encode = (value, maxBytes) => {
    let bytes=0,nodes=0; const parts=[],ancestors=new Set();
    const add=text=>{bytes+=byteLength(text);if(bytes>maxBytes)fail('OUTPUT_LIMIT_EXCEEDED');parts.push(text);};
    const str=text=>{if(byteLength(text)>maxBytes-bytes)fail('OUTPUT_LIMIT_EXCEEDED');add(stringify(text));};
    const invalid=(reason,path)=>{const e=new Error('INVALID_JSON');e.code='INVALID_JSON';e.jsonIssue={reason,path};throw e;};
    const visit=(v,d,path)=>{
      if(++nodes>20000||d>32)fail('JSON_LIMIT_EXCEEDED');
      if(v===null)return add('null');
      if(typeof v==='string')return str(v);
      if(typeof v==='boolean')return add(v?'true':'false');
      if(typeof v==='number'&&finite(v))return add(stringify(v));
      if(typeof v==='number')invalid('non_finite',path);
      if(typeof v!=='object')invalid(typeof v,path);
      if(ancestors.has(v))invalid('cycle',path);
      if(symbols(v).length)invalid('symbol',path);
      if(!isArray(v)&&prototype(v)!==plain&&prototype(v)!==null)invalid('non_plain_object',path);
      ancestors.add(v);
      if(isArray(v)) {
        if(v.length>20000-nodes)fail('JSON_LIMIT_EXCEEDED');add('[');
        for(let i=0;i<v.length;i++) {const p=descriptor(v,String(i));if(!p)invalid('sparse_array',[...path,i]);if(!('value' in p))invalid('accessor',[...path,i]);if(i)add(',');visit(p.value,d+1,[...path,i]);}
        add(']');
      } else {
        const names=keys(v);if(names.length>20000-nodes)fail('JSON_LIMIT_EXCEEDED');add('{');
        for(let i=0;i<names.length;i++) {
          const key=names[i];if(key==='__proto__'||key==='constructor'||key==='prototype')invalid('unsafe_key',[...path,i]);
          const p=descriptor(v,key);if(!('value' in p))invalid('accessor',[...path,i]);
          if(i)add(',');str(key);add(':');visit(p.value,d+1,[...path,i]);
        }add('}');
      }ancestors.delete(v);
    };visit(value,0,[]);return parts.join('');
  };
  const encodeAt = (value, maxBytes, phase) => {
    try { return encode(value,maxBytes); }
    catch(error) { error.phase=phase; throw error; }
  };
  const guardRead = (value, shape, readId) => {
    if(!shape)return value;
    const cached=new WeakMapValue();
    const candidates=(ids,target)=>{
      const found=[],seen=new SetValue(),kind=isArray(target)?'array':target===null?'null':typeof target;
      const visit=id=>{
        if(seen.has(id))return;seen.add(id);
        const node=shape.nodes[id];if(!node)return;
        if(node.types&&!node.types.includes(kind))return;
        found.push(node);
        if(node.ref!==undefined)visit(node.ref);
        for(const branch of node.branches||[])visit(branch);
      };
      for(const id of ids)visit(id);return found;
    };
    const wrap=(target,ids)=>{
      if(!target||typeof target!=='object')return target;
      if(cached.has(target))return cached.get(target);
      const nodes=candidates(ids,target);
      const children=(key,checking)=>{
        const child=[];
        if(isArray(target)) {
          if(typeof key==='string'&&/^(0|[1-9][0-9]*)$/.test(key))
            for(const node of nodes)if(node.item!==undefined)child.push(node.item);
        } else if(typeof key==='string') {
          let declared=false,open=false,closed=false;
          for(const node of nodes) {
            if(node.fields&&own(node.fields,key)){declared=true;child.push(node.fields[key]);}
            else if(typeof node.extra==='number'){open=true;child.push(node.extra);}
            else if(node.extra===true)open=true;
            if(node.extra===false)closed=true;
          }
          // Promise assimilation and JSON serialization probe these hooks.
          // Declared optional fields and inherited JSON helpers keep JS semantics.
          if(checking&&!declared&&!open&&closed&&!has(target,key)&&key!=='then'&&key!=='toJSON') {
            const e=new Error('SANDBOX_SCHEMA_FIELD_ERROR');e.code='SANDBOX_SCHEMA_FIELD_ERROR';e.schemaIssueRef={readId,nodes:ids};throw e;
          }
        }
        return child;
      };
      const guarded=new ProxyValue(target,{
        get(target,key,receiver){
          const child=children(key,true),result=get(target,key,receiver);
          const property=descriptor(target,key);
          // Scripts may replace a field with their own immutable value. Proxy
          // invariants require returning that exact value without wrapping it.
          if(property&&property.configurable===false&&property.writable===false&&'value' in property)return result;
          return child.length?wrap(result,child):result;
        }
      });
      cached.set(target,guarded);cached.set(guarded,guarded);
      // Host JSON starts mutable. Store its guarded children before exposing
      // descriptors, so freeze and copied descriptors preserve exact identity.
      for(const key of keys(target)) {
        const child=children(key,false),property=descriptor(target,key);
        if(child.length&&property&&'value' in property&&(property.writable||property.configurable))
          define(target,key,{...property,value:wrap(property.value,child)});
      }
      return guarded;
    };
    return wrap(value,[shape.root]);
  };
  const invoke = async (operation,name,args) => {
    if(typeof name!=='string'||name.length>128||!args||isArray(args)||typeof args!=='object')fail('INVALID_MESSAGE');
    const response=parse(await host(encodeAt({operation,name,args},262144,'parameters')));
    if(response.error) {const e=new Error(response.error.message);e.code=response.error.code;throw e;}
    return operation==='call'?guardRead(response.value,response.shape,response.readId):response.value;
  };
  const api=freeze({
    call:(name,args)=>invoke('call',name,args),
    propose:(name,args)=>invoke('propose',name,args),
    ref:(action,path)=>{
      if(!action||typeof action.stepId!=='string'||!isArray(path)||!path.length||path.length>32)fail('INVALID_REFERENCE');
      for(const key of path)if(typeof key!=='string'||!key.length||key.length>128||key==='__proto__'||key==='constructor'||key==='prototype')fail('INVALID_REFERENCE');
      return freeze({$codeRef:freeze({stepId:action.stepId,path:freeze([...path])})});
    }
  });
  return (sourceInput,run) => Promise.resolve(run(api,sourceInput)).then(value=>{
    if(value===undefined) {const e=new Error('SANDBOX_MISSING_RETURN');e.code='SANDBOX_MISSING_RETURN';e.phase='result';throw e;}
    return encodeAt(value,65536,'result');
  });
})()`;
