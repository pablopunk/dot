.PHONY: test e2e build release build-all clean install

BLOOD ?= blood
OUT ?= dist/dot
VERSION ?= $(shell git describe --tags --always 2>/dev/null || echo "dev")
# Release builds run on any CPU of their architecture and are optimized for size.
RELEASE_FLAGS ?= --release --opt z
export BLOOD

test:
	$(BLOOD) test

e2e: build
	tests/e2e.sh $(OUT)
	tests/submodules.sh $(OUT)
	tests/git-sync.sh $(OUT)

build:
	scripts/build.sh $(OUT) $(VERSION)

release:
	BLOOD_CPU=generic scripts/build.sh $(OUT) $(VERSION) $(RELEASE_FLAGS)

# Builds this host's release binary under its release asset name
# (dot-{linux,darwin,windows}-{x64,arm64}[.exe]). Blood links natively, so each platform
# builds on its own machine; see .github/workflows/release.yml.
build-all:
	BLOOD_CPU=generic scripts/build.sh dist/$$(scripts/asset-name.sh) $(VERSION) $(RELEASE_FLAGS)

clean:
	rm -rf dist

install: build
	sudo cp $(OUT) /usr/local/bin/dot
	cp $(OUT) $(HOME)/.local/bin/dot 2>/dev/null || true
