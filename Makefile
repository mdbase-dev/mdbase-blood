.DEFAULT_GOAL := all
BLOOD ?= $(if $(wildcard .tools/blood),./.tools/blood,blood)
export BLOOD_TOOLCHAIN := local
export BLOOD_JOBS ?= 2
export BLOOD_CC ?= $(CURDIR)/scripts/clang-safe
ifneq ($(wildcard .tools/blood),)
export BLOOD_STD_STORE ?= $(CURDIR)/.tools/std-store
endif
SOURCES := $(wildcard src/*.blood) package.blood .blood-version scripts/clang-safe
.PHONY: all setup native wasm dev test check oracle compare clean
setup:
	scripts/toolchain
build:
	mkdir -p build
native: build/mdbase
dev: | build
	$(BLOOD) build mdbase.main --dev -o build/dev
wasm: build/mdbase.wasm
all: native wasm
build/mdbase: $(SOURCES) | build
	$(BLOOD) build mdbase.main -o $@
build/mdbase.wasm: $(SOURCES) | build
	$(BLOOD) build mdbase --target wasm32-unknown-unknown --emit cdylib -o $@
oracle:
	scripts/build-oracle
test:
	$(BLOOD) test
check:
	$(BLOOD) check
	$(BLOOD) lint
compare: all
	node scripts/compare.mjs
clean:
	rm -rf build
