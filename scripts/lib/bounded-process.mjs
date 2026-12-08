import { spawn } from 'node:child_process';

/** 独立进程组有界执行，TERM 后仍阻塞的前台命令及后代一并退出。 */
export function runBoundedProcess(command, args, { timeoutMs, graceMs = 1000 } = {}) {
  return new Promise((resolve, reject) => {
    const grouped = process.platform !== 'win32';
    const child = spawn(command, args, { detached: grouped, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '', timedOut = false, killTimer, closed, escalated = false;
    const append = chunk => { output = (output + chunk).slice(-1024 * 1024); };
    child.stdout.on('data', append); child.stderr.on('data', append);
    const signal = name => {
      try { if (grouped) process.kill(-child.pid, name); else child.kill(name); }
      catch (error) { if (error.code !== 'ESRCH') throw error; }
    };
    const timer = setTimeout(() => {
      timedOut = true; signal('SIGTERM');
      // leader 可能先退出且后代关闭了输出管道，不能因此取消进程组收尾。
      killTimer = setTimeout(() => {
        signal('SIGKILL'); escalated = true;
        if (closed) resolve({ ...closed, output, timedOut });
      }, graceMs);
    }, timeoutMs);
    const clear = () => { clearTimeout(timer); clearTimeout(killTimer); };
    child.once('error', error => { clear(); reject(error); });
    child.once('close', (code, signal) => {
      closed = { code, signal }; clearTimeout(timer);
      if (!timedOut || escalated) { clear(); resolve({ ...closed, output, timedOut }); }
    });
  });
}
