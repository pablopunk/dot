#!/bin/sh
# Builds dot with Blood. Usage: scripts/build.sh OUT VERSION [blood build flags...]
# The version is compiled in through src/version.blood, which is put back afterwards.
set -eu
out=$1
version=$2
shift 2
cd "$(dirname "$0")/.."
case $version in
  *[!A-Za-z0-9._+-]*) echo "build: invalid version '$version'" >&2; exit 2 ;;
esac
file=src/version.blood
saved=$(mktemp)
cp "$file" "$saved"
restore() { cp "$saved" "$file"; rm -f "$saved"; }
trap restore EXIT
trap 'exit 130' INT TERM
cat > "$file" <<BLOOD
namespace dot

/// The release this binary was built from; \`make build\` writes it in.
pub fn version() -> str {
    "$version"
}
BLOOD
mkdir -p "$(dirname "$out")"
${BLOOD:-blood} build dot.main -o "$out" "$@"
