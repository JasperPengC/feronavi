#!/bin/sh
# Report the libLLVM dependency declared by PostgreSQL's JIT provider.
set -eu

pkglibdir="$(pg_config --pkglibdir)"
provider="$pkglibdir/llvmjit.so"
if [ ! -s "$provider" ]; then
    echo "PostgreSQL JIT provider is missing: $provider" >&2
    exit 1
fi

needed="$(scanelf -BF '%n' "$provider")"
soname="$(printf '%s\n' "$needed" | tr ',' '\n' | sed -n '/^libLLVM\.so\.[0-9][0-9.]*$/p')"
# The provider gets PostgreSQL symbols from the server process. Standalone ldd
# can report unresolved symbols, but must still resolve the exact LLVM SONAME.
library="$(ldd "$provider" 2>/dev/null | awk -v soname="$soname" '$1 == soname && $2 == "=>" && $3 ~ /^\// { print $3 }')"
if [ -z "$soname" ] || [ ! -s "$library" ]; then
    echo "Could not resolve PostgreSQL JIT provider's LLVM dependency: $provider" >&2
    exit 1
fi

printf '%s\n' "$library"
