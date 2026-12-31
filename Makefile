.DEFAULT_GOAL := all
BLOOD ?= $(if $(wildcard .tools/blood),./.tools/blood,blood)
export BLOOD_TOOLCHAIN := local
# Blood 0.0.28 also uses BLOOD_JOBS to limit the Wasm ThinLTO linker.
# Keep an explicit environment or command-line cap for shared builders.
ifeq ($(origin BLOOD_JOBS),undefined)
build/mdbase.wasm build/current-helpers.wasm: export BLOOD_JOBS := 4
endif
export BLOOD_JOBS ?= 2
export BLOOD_CC ?= $(CURDIR)/scripts/clang-safe
ifneq ($(wildcard .tools/blood),)
export BLOOD_STD_STORE ?= $(CURDIR)/.tools/std-store
endif
SOURCES := $(wildcard src/*.blood) bindings/wasm/helpers.c package.blood .blood-version scripts/clang-safe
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
	touch $@
build/mdbase.wasm: $(SOURCES) | build
	$(BLOOD) build mdbase --target wasm32-unknown-unknown --emit cdylib -o $@
	touch $@
oracle:
	scripts/build-oracle
test:
	$(BLOOD) test
	BLOOD="$(BLOOD)" scripts/wire-codec --test
check:
	$(BLOOD) check
	$(BLOOD) lint
compare: all
	node scripts/compare.mjs
clean:
	rm -rf build

.PHONY: blood-package blood-client blood-embedding blood-bench desktop-client
blood-package:
	scripts/blood-package
blood-client:
	BLOOD="$(BLOOD)" scripts/blood-package --client
blood-embedding:
	BLOOD="$(BLOOD)" scripts/blood-package --test
blood-bench:
	BLOOD="$(BLOOD)" scripts/blood-package --bench
desktop-client:
	BLOOD="$(BLOOD)" scripts/test-desktop-client

# Optional direct SQLite host. The plain CLI and Wasm have no SQLite link.
HOST_SOURCES := $(SOURCES) $(wildcard bindings/host/src/*.blood) bindings/host/package.blood bindings/host/sqlite.c scripts/blood-host templates/mdbase/README.md
.PHONY: native-library library-race library-package library-client library-check library-interrupt library-tests library-parity
native-library: build/mdbase-local
.PHONY: wire-oracle wire-codec wire-parity
wire-oracle: | build
	scripts/wire-oracle
wire-codec: | build
	BLOOD="$(BLOOD)" scripts/wire-codec
wire-parity: wire-codec
	node scripts/test-wire-codec.mjs

.PHONY: data-cli data-check data-tests data-upstream data-parity
data-cli: build/mdbase-data
build/mdbase-data: $(HOST_SOURCES) $(wildcard bindings/host/commands/*.blood bindings/wire/cbor*.blood) | build
	BLOOD="$(BLOOD)" scripts/blood-host commands
	touch $@
data-check: | build
	BLOOD="$(BLOOD)" scripts/blood-host commands-check
data-tests: data-check data-cli
	python3 -B test/test_data_cli.py
data-upstream: shared
	scripts/build-planner-tests commands
data-parity: all shared data-cli
	python3 -B scripts/test-data-commands.py $(DATA_TARGETS)
	python3 -B scripts/test-command-parity.py
.PHONY: library-rust library-rust-upstream library-addon library-addon-parity library-addon-race
library-rust: library-shared
	scripts/test-library-rust tests
library-rust-upstream: library-shared
	scripts/test-library-rust upstream
library-addon: library-shared
	scripts/test-library-rust addon
library-addon-parity: all library-addon
	@test -f .reference/node/rust.node || { echo 'Run make node-oracle first.' >&2; exit 1; }
	scripts/package-tests --addon
	scripts/package-tests --compare --backend addon --steps 1536 $(foreach path,$(wildcard build/apps/*.json),--apps $(path))
library-addon-race: native-library library-addon-parity
	node --no-warnings scripts/local-race.mjs --standalone --addon --reference

.PHONY: library-shared library-embedding
library-shared: build/libmdbase_local.so
build/libmdbase_local.so: $(HOST_SOURCES) bindings/host/abi.blood $(if $(wildcard build/mdbase_local.h),,missing-header) | build
	BLOOD="$(BLOOD)" scripts/blood-host shared
	touch $@
library-embedding: library-shared
	BLOOD="$(BLOOD)" scripts/blood-host abi-check
	CC="$(CC)" scripts/test-library-abi
	PYTHONPATH=bindings/python python3 -m unittest discover -s test -p 'test_library.py' -v
build/mdbase-local: $(HOST_SOURCES) | build
	BLOOD="$(BLOOD)" scripts/blood-host build
	touch $@
build/host-probe: $(HOST_SOURCES) bindings/host/test/library_probe.blood test/journal_probe.blood bindings/host/test/host_probe.h | build
	BLOOD="$(BLOOD)" scripts/blood-host probe
	touch $@
library-package:
	BLOOD="$(BLOOD)" scripts/blood-host package
library-client:
	BLOOD="$(BLOOD)" scripts/blood-host client
library-check:
	BLOOD="$(BLOOD)" scripts/blood-host check
	BLOOD="$(BLOOD)" scripts/blood-host test
library-interrupt: all native-library build/host-probe
	MDBASE_TEST_STANDALONE=1 node --no-warnings --test --test-concurrency=1 test/local-interrupt.mjs test/local-publication.mjs
ifeq ($(shell uname -s),Linux)
	node --no-warnings --test --test-concurrency=1 test/publication-order.mjs
endif
.PHONY: native-peer-tests native-peer-race native-checkout-tests
native-peer-tests: all native-library build/host-probe
	node --no-warnings --test --test-concurrency=1 test/native-peer.mjs test/native-peer-files.mjs test/native-peer-backup.mjs
native-peer-race: all native-library
	node --no-warnings scripts/replica-race.mjs --standalone
native-checkout-tests: all native-library build/host-probe
	MDBASE_TEST_CHECKOUT=1 node --no-warnings --test --test-concurrency=1 test/native-checkout.mjs test/replica-folder-interrupt.mjs test/native-checkout-files.mjs test/replica-folder-files.test.mjs test/mixed-folder-races.mjs test/mixed-layout-interrupt.mjs test/mixed-resolve-retry.mjs test/mixed-submit-retry.mjs test/mixed-repair.mjs
.PHONY: library-read-races
library-read-races: native-library
	python3 -B test/test_host_read.py
	python3 -B test/test_parallel_reads.py
	python3 -B test/test_parallel_index.py
library-tests: all native-library library-check library-client library-interrupt native-peer-tests native-checkout-tests library-read-races
	MDBASE_BLOOD_BACKEND=standalone MDBASE_TEST_STANDALONE=1 node --no-warnings --test --test-concurrency=1 test/local.test.mjs test/local-budget.test.mjs test/local-protection.test.mjs test/local-journal-mode.test.mjs test/native-library.mjs
	node --no-warnings examples/local.mjs standalone
library-race: all native-library
	node --no-warnings scripts/local-race.mjs --standalone
library-parity: all native-library
	@test -f .reference/node/rust.node || { echo 'Build the Connect reference with make node-oracle first.' >&2; exit 1; }
	scripts/package-tests --compare --backend standalone --steps 1536 $(foreach path,$(wildcard build/apps/*.json),--apps $(path))
	scripts/package-tests --standalone

.PHONY: offline conformance host journal-model journal-interrupt store-interrupt store-race local-interrupt
host: all
	node --no-warnings --test --test-concurrency=1 test/*.test.mjs
build/journal-probe: $(SOURCES) test/journal_probe.blood | build
	$(BLOOD) build mdbase.journal_probe.main --dev -o $@
journal-interrupt: all build/journal-probe
	node --test --test-concurrency=1 test/journal-native.mjs
# Linux fault injection. Only this test library can interrupt fsync.
.PHONY: journal-flush
ifeq ($(shell uname -s),Linux)
build/journal-sync.so: test/sync-profile.c | build
	$(CC) -std=c11 -O2 -Wall -Wextra -Werror -shared -fPIC -DMDBASE_INJECT_SYNC $< -o $@ -ldl
journal-flush: all build/journal-sync.so
	node --no-warnings --test test/journal-flush.mjs
else
journal-flush:
	@echo 'Journal flush injection requires Linux.'
endif
journal-model: all
	node scripts/journal-model.mjs
	node scripts/journal-model.mjs --layout
store-race: all
	node --no-warnings scripts/store-race.mjs
store-interrupt: all
	node --no-warnings --test --test-concurrency=1 test/store-interrupt.mjs
local-interrupt: all
	node --no-warnings --test --test-concurrency=1 test/local-interrupt.mjs
offline: check test blood-embedding compare host journal-interrupt store-interrupt local-interrupt replica-interrupt
.PHONY: local-race replica-race replica-interrupt
replica-race: all
	node --no-warnings scripts/replica-race.mjs
replica-interrupt: all
	node --no-warnings --test --test-concurrency=1 test/replica-interrupt.mjs test/replica-folder-interrupt.mjs
local-race: all
	node --no-warnings scripts/local-race.mjs
conformance: offline embedding journal-model journal-flush store-race local-race replica-race
	@test -x build/mdbase-oracle && test -d .reference/runtime/conformance/spec || { echo 'Run make oracle with CONNECT pointing at the reference checkout' >&2; exit 1; }
	$(MAKE) helpers
	node scripts/replays.mjs
	PYTHONPATH=bindings/python python3 scripts/embedded_replay.py
	node scripts/differential.mjs
	node scripts/yaml-corpus.mjs
	node scripts/admission.mjs
	node scripts/schema-differential.mjs
	node scripts/catalog.mjs
	node scripts/membership.mjs
	node scripts/index-keys.mjs
	node scripts/index-rows.mjs
	node scripts/sql-queries.mjs
	node scripts/bench-core.mjs --sizes 400 --runs 2
	node scripts/bench-indexed.mjs --size 1024 --rounds 4
	node scripts/query-profile.mjs
	node scripts/query-candidates.mjs
	node scripts/query-lookups.mjs
	node scripts/query-pages.mjs
	node scripts/bench-pages.mjs --size 1024 --limit 51
	node scripts/resources.mjs
	node scripts/packs.mjs
	node scripts/tasknotes.mjs
	node scripts/setup.mjs
	node scripts/setup-directories.mjs
	node scripts/contract-records.mjs
	node scripts/moves.mjs
	node scripts/collections.mjs
	node scripts/backlink-differential.mjs
	node scripts/merges.mjs
	node scripts/saves.mjs
	node scripts/history-differential.mjs
	node scripts/files.mjs --resident
	node scripts/plans.mjs --resident
	node scripts/unique-plans.mjs --resident
	node scripts/unique-pairs.mjs --resident
	node scripts/resource-history.mjs --resident
	node scripts/lifecycle-plans.mjs --resident
	node scripts/retained.mjs --resident
	node scripts/body-cache.mjs
	node scripts/evolving-planner.mjs
	node scripts/bench-history.mjs --size 1024 --rounds 4
	node scripts/temporal.mjs
	node scripts/modified.mjs
	node scripts/session-differential.mjs
	node scripts/inventory.mjs
	node scripts/bench-inventory.mjs --size 1024 --rounds 4
	node scripts/bases-plans.mjs
	node scripts/bases-scan.mjs
	node scripts/bench-scan.mjs --size 1024 --runs 1
	node scripts/bases-windows.mjs --candidates
	node scripts/bases-session.mjs --candidates
	node scripts/bases-session.mjs --candidates --files
	node scripts/bases-windows.mjs
	node scripts/bases-session.mjs
	node scripts/bases-session.mjs --files
	node scripts/bench-board.mjs --size 1024 --rounds 4 --files
	node scripts/obsidian.mjs
	node scripts/source-tags.mjs
	python3 scripts/migration_smoke.py
	node scripts/migrations.mjs
	python3 scripts/spec.py

SHLIB := build/libmdbase.$(if $(filter Darwin,$(shell uname -s)),dylib,so)
.PHONY: shared embedding rust-embedding missing-header
shared: $(SHLIB)
$(SHLIB): $(SOURCES) $(if $(wildcard build/mdbase.h),,missing-header) | build
	$(BLOOD) build mdbase --emit cdylib --emit-header build/mdbase.h -o $(SHLIB)
	touch $(SHLIB)
.PHONY: node-binding node-embedding
node-binding: build/mdbase-engine.node
build/mdbase-engine.node: $(SHLIB) bindings/node/engine.c scripts/build-node
	CC="$(CC)" scripts/build-node
node-embedding: all node-binding
	node --no-warnings --test --test-concurrency=1 test/node-embedding.mjs
rust-embedding: shared
	scripts/test-rust
embedding: shared
	$(CC) -std=c11 -O2 -Wall -Wextra -Werror -pthread -Ibuild test/embedding.c $(SHLIB) -o build/embedding
	./build/embedding
	PYTHONPATH=bindings/python python3 -m unittest discover -s test -p 'test_embedding.py' -v

.PHONY: helpers helpers-current helpers-module
helpers-module: build/current-helpers.wasm
build/current-helpers.wasm: $(SOURCES) scripts/helper-module bindings/wasm/current/package.blood bindings/wasm/current/helper_abi.blood | build
	BLOOD="$(BLOOD)" scripts/helper-module
helpers-current: all helpers-module
	scripts/build-helper-wasm
	MDBASE_HELPERS_CURRENT=1 $(MAKE) helpers
helpers: all
	scripts/helper-source
	node scripts/helpers.mjs
	node scripts/helper-catalog.mjs
	node scripts/helper-packs.mjs
	node scripts/helper-setup.mjs
	node scripts/helper-tasknotes.mjs
	node scripts/helper-query.mjs

.PHONY: replica-oracle replica-reference replica-parity replica-demo
replica-demo: all
	node --no-warnings examples/replica.mjs
replica-oracle:
	scripts/build-replica-oracle
replica-reference:
	node scripts/replica-reference.mjs
replica-parity: all
	node scripts/replica-compare.mjs

.PHONY: replica-bridge connect-parity planner-tests upstream-planner history-bridge typed-plans
replica-bridge: shared
	scripts/build-replica-oracle --bridge
connect-parity: all shared
	node scripts/replica-bridge.mjs
.PHONY: planner-cost
planner-cost: all shared
	@for target in native wasm embedded; do \
		echo "$$target"; \
		printf '%s\n' '{"size":10000,"rounds":7}' | build/history-bridge "$$target" --measure || exit 1; \
	done
history-bridge: shared
	scripts/build-replica-oracle --histories
.PHONY: planner-boundaries planner-catalog
planner-catalog: all shared
	node scripts/planner-catalog.mjs
	node scripts/planner-boundaries.mjs --resident
planner-boundaries: all shared
	node scripts/planner-boundaries.mjs
typed-plans: all shared
	node scripts/typed-plans.mjs
planner-tests: shared
	scripts/build-planner-tests core
	scripts/build-planner-tests replica
upstream-planner: all shared
	node scripts/test-upstream.mjs

.PHONY: planner-host-tests host-planner connect-wasm connect-app-wasm link-connect-wasm runtime-sdk runtime-worker
planner-host-tests: shared
	scripts/build-planner-tests hosts
host-planner: all shared
	node scripts/test-host-planner.mjs $(HOST_PLANNER_ARGS)
.PHONY: ingest-replay
ingest-replay: native shared
	python3 -B scripts/ingest-replay.py
connect-wasm: wasm
	scripts/build-connect-wasm
	scripts/link-runtime-wasm
connect-app-wasm: wasm
	scripts/build-connect-wasm app
	scripts/link-runtime-wasm app
link-connect-wasm: wasm
	scripts/link-runtime-wasm
	scripts/link-runtime-wasm app
runtime-sdk:
	scripts/runtime-sdk $(or $(RUNTIME_SUITE),all)
runtime-worker:
	scripts/runtime-sdk worker

.PHONY: editor editor-tests editor-storage editor-backup editor-planner editor-reference editor-integration
editor: wasm
	scripts/editor build
editor-tests: all node-binding
	scripts/editor test $(EDITOR_GROUPS)
editor-storage: wasm
	scripts/editor storage
editor-backup: wasm native-library
	MDBASE_PEER_BINARY="$(CURDIR)/build/mdbase-local" scripts/editor peer-backup
editor-planner: all
	node scripts/sdk-crossing.mjs
editor-reference:
	scripts/editor reference $(EDITOR_GROUPS)
editor-integration: all node-binding
	scripts/editor integration

.PHONY: tasknotes-app tasknotes-tests tasknotes-folder tasknotes-compare workspace
tasknotes-app: wasm
	scripts/tasknotes-app build
tasknotes-tests: wasm
	scripts/tasknotes-app test $(TASKNOTES_GROUPS)
tasknotes-folder: data-cli wasm
	scripts/tasknotes-app folder
tasknotes-compare: data-cli wasm reference-stdio
	python3 -B scripts/test-tasknotes-contract.py
workspace: editor tasknotes-app
	node scripts/combine-apps.mjs

.PHONY: sdk-file-interrupt
sdk-file-interrupt: all native-library build/host-probe
	MDBASE_PEER_BINARY="$(CURDIR)/build/mdbase-local" MDBASE_PEER_PROBE="$(CURDIR)/build/host-probe" scripts/sdk-tests file-interrupt
.PHONY: sdk-tests sdk-stdio sdk-stdio-bench sdk-editor sdk-demo sdk-client sdk-bench sdk-views-bench
sdk-views-bench: all
	scripts/sdk-tests views $(BENCH_ARGS)
sdk-bench: all
	scripts/sdk-tests bench $(BENCH_ARGS)
sdk-stdio-bench: data-cli $(if $(filter vault,$(BENCH_ARGS)),native)
	scripts/sdk-tests folder-bench $(BENCH_ARGS)
sdk-stdio: data-cli wasm
	scripts/sdk-tests stdio
.PHONY: sdk-clients sdk-clients-compare sdk-vault sdk-vault-compare sdk-vault-replay
sdk-vault: data-cli
	scripts/sdk-clients vault
sdk-vault-compare: data-cli reference-stdio
	scripts/sdk-clients vault-compare
sdk-vault-replay: data-cli
	scripts/sdk-clients vault-replay
sdk-clients: data-cli
	scripts/sdk-clients test
sdk-clients-compare: data-cli reference-stdio
	scripts/sdk-clients compare
.PHONY: reference-stdio sdk-receipt-parity
reference-stdio: build/reference-stdio
build/reference-stdio: scripts/connect-version scripts/build-reference-stdio scripts/reference-stdio.rs | build
	scripts/build-reference-stdio
# Keep this experiment out of the ordinary SDK, CLI and npm builds.
.PHONY: hybrid-stdio sdk-hybrid sdk-storage-bench
hybrid-stdio: build/hybrid-stdio
build/hybrid-stdio: $(SHLIB) scripts/connect-version scripts/build-reference-stdio scripts/reference-stdio.rs \
        scripts/stage-binding scripts/stage-planner scripts/node-planner.rs \
        $(wildcard bindings/connect-planner/src/*.rs bindings/rust/src/*.rs) \
        bindings/rust/Cargo.toml bindings/rust/build.rs | build
	scripts/build-reference-stdio hybrid
build/journal-control: scripts/build-journal-control | build
	BLOOD="$(BLOOD)" scripts/build-journal-control
.PHONY: sdk-commit-bench
sdk-commit-bench: native shared data-cli build/journal-control reference-stdio
	scripts/sdk-tests storage-bench $(or $(BENCH_ARGS),vault 8 5 --commits)
sdk-storage-bench: native data-cli hybrid-stdio reference-stdio
	scripts/sdk-tests storage-bench $(BENCH_ARGS)
sdk-hybrid: data-cli hybrid-stdio
	scripts/sdk-hybrid
sdk-receipt-parity: data-cli reference-stdio
	scripts/sdk-tests receipts
.PHONY: sdk-stdio-interrupt
build/data-probe: $(HOST_SOURCES) $(wildcard bindings/host/commands/*.blood bindings/wire/cbor*.blood) bindings/host/test/data_probe.blood test/journal_probe.blood bindings/host/test/host_probe.h | build
	BLOOD="$(BLOOD)" scripts/blood-host commands-probe
	touch $@
sdk-stdio-interrupt: data-cli all build/data-probe
	MDBASE_DATA_PROBE="$(CURDIR)/build/data-probe" scripts/sdk-tests stdio
sdk-tests: all
	scripts/sdk-tests test
sdk-editor: all
	scripts/sdk-tests editor
sdk-demo: all
	scripts/sdk-tests demo
sdk-client: all
	scripts/sdk-tests client

.PHONY: testbed standalone models models-sqlite models-review models-transfers models-publication interop workflow workflow-demo cel-host
cel-host: all
	node scripts/cel-tests.mjs
	node scripts/cel-compare.mjs
workflow-demo: all
	node --no-warnings examples/workflow.mjs native
	node --no-warnings examples/workflow.mjs wasm
workflow: workflow-demo
	node scripts/workflow-schemas.mjs --check
	node scripts/workflow-tests.mjs
	node scripts/workflow-compare.mjs
interop: all
	node scripts/interop-tests.mjs
	node scripts/interop-compare.mjs
models: all
	python3 scripts/models.py
	node scripts/model-sessions.mjs
	node scripts/model-replicas.mjs
	node scripts/model-loans.mjs
models-publication: all native-library build/host-probe
	python3 scripts/models.py --filter 'edges: publication' >build/publication-edges.log
	node --no-warnings scripts/model-publication.mjs build/publication-edges.log
models-transfers: all native-library node-binding
	python3 scripts/models.py --filter 'edges: attachment' >build/transfer-edges.log
	node --no-warnings scripts/model-transfers.mjs build/transfer-edges.log wasm embedded standalone
models-review: all native-library build/host-probe
	python3 scripts/models.py --filter 'edges: offline' >build/review-edges.log
	node --no-warnings scripts/model-review.mjs build/review-edges.log
models-sqlite: all native-library
	node --no-warnings scripts/model-loans-sqlite.mjs
testbed: all
	node --no-warnings scripts/testbed-run.mjs
standalone: all
	spec="$$(scripts/spec-source)" && python3 scripts/spec.py --spec "$$spec"

.PHONY: test-vault
test-vault: all
	@test -x build/mdbase-oracle || { echo 'Run make oracle first' >&2; exit 1; }
	node scripts/test-vault.mjs

.PHONY: legacy
legacy: all
	node scripts/migrations.mjs --legacy

.PHONY: playground exchange
exchange: playground
playground: wasm
	node scripts/playground.mjs

.PHONY: fieldwork local-demo node-oracle local-parity
fieldwork: all
	node examples/fieldwork.mjs native
	node examples/fieldwork.mjs wasm
local-demo: all
	node --no-warnings examples/local.mjs native
	node --no-warnings examples/local.mjs wasm
.PHONY: node-hybrid bench-hybrid hybrid-parity hybrid-switch hybrid-links
node-oracle:
	scripts/build-node-oracle
node-hybrid: shared
	scripts/build-node-hybrid
hybrid-parity: all shared
	@test -f .reference/node/rust.node -a -f build/hybrid.node || { echo 'Build both storage hosts with make node-oracle node-hybrid first.' >&2; exit 1; }
	node scripts/check-hybrid.mjs $(foreach path,$(wildcard build/apps/*.json),--apps $(path))
hybrid-switch: all shared
	@test -f .reference/node/rust.node -a -f build/hybrid.node || { echo 'Build both storage hosts with make node-oracle node-hybrid first.' >&2; exit 1; }
	scripts/package-tests --node-client
	node scripts/switch-hybrid.mjs
hybrid-links: all shared reference-stdio hybrid-stdio
	@test -f .reference/node/rust.node -a -f build/hybrid.node || { echo 'Build both storage hosts with make node-oracle node-hybrid first.' >&2; exit 1; }
	scripts/package-tests --node-client
	scripts/sdk-tests setup
	node scripts/switch-links.mjs --stock
	node scripts/switch-links.mjs --control
	node scripts/switch-links.mjs
bench-hybrid: all shared
	@test -f .reference/node/rust.node -a -f build/hybrid.node || { echo 'Build both storage hosts with make node-oracle node-hybrid first.' >&2; exit 1; }
	node scripts/bench-pair.mjs rust:rust storage:hybrid $(BENCH_ARGS)
local-parity: all
	@test -f .reference/node/rust.node || { echo 'Build the Connect reference with make node-oracle first.' >&2; exit 1; }
	scripts/package-tests --compare --steps 1536 $(foreach path,$(wildcard build/apps/*.json),--apps $(path))
	scripts/package-tests --blood
	scripts/package-tests --native

.PHONY: package
package: all helpers-module $(if $(or $(wildcard build/mdbase-local),$(filter 1,$(HOST_LIBRARY))),native-library) \
    $(if $(or $(wildcard build/mdbase-data),$(filter 1,$(HOST_LIBRARY))),data-cli) \
    $(if $(or $(wildcard build/mdbase-engine.node),$(filter 1,$(NODE_BINDING))),node-binding)
	node scripts/check-package.mjs

.PHONY: sdk-installed
sdk-installed:
	$(MAKE) HOST_LIBRARY=1 package
	scripts/sdk-tests installed

.PHONY: bundle offline-kit
bundle offline-kit: $(if $(or $(wildcard build/libmdbase_local.so),$(filter 1,$(HOST_LIBRARY))),library-shared)
bundle: package shared playground
	BLOOD="$(BLOOD)" python3 scripts/bundle.py
offline-kit: package shared playground models
	BLOOD="$(BLOOD)" python3 scripts/bundle.py --offline
