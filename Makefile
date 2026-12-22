.DEFAULT_GOAL := build

PKG_VERSION := $(shell python3 -c 'import json; print(json.load(open("package.json"))["version"])')
DIST := dist
VSIX := $(DIST)/mortar-$(PKG_VERSION).vsix
SUMS := $(DIST)/SHA256SUMS
NODE_MODULES := node_modules/.package-lock.json
PNG := resources/logo.png
SVG := docs/media/icon.svg
LEVEL ?= minor

.PHONY: all build compile watch deps lint test test-e2e precommit bump release package media logo clean clean-intermediates

all: build

$(NODE_MODULES): package-lock.json
	npm ci

deps: $(NODE_MODULES)

compile: $(NODE_MODULES)
	npm run compile

build: compile
	mkdir -p $(DIST)
	rm -f $(SUMS)
	npx --no-install vsce package --no-dependencies --out $(VSIX)

watch: $(NODE_MODULES)
	npm run watch

lint: $(NODE_MODULES)
	npm run lint
	python3 -m unittest test.test_release.ReleaseMetadataAndHygieneTest -v

test: compile
	node --test test/*.test.mjs
	python3 -m unittest discover -s test -p "test_*.py" -v

test-e2e: release
	MORTAR_TEST_E2E=1 python3 -m unittest discover -s test -p "test_*.py" -v

precommit: lint release test test-e2e

bump:
	python3 scripts/bump.py --level "$(LEVEL)" $(if $(VERSION),--version "$(VERSION)",)

release: build
	cd $(DIST) && LC_ALL=C sha256sum mortar-$(PKG_VERSION).vsix > SHA256SUMS
	cd $(DIST) && LC_ALL=C sha256sum -c SHA256SUMS

package: release

media: compile
	python3 scripts/render_media.py

logo: $(SVG)
	inkscape $(SVG) --export-type=png --export-filename=$(PNG) -w 256 -h 256

clean:
	rm -rf out $(DIST) mortar.vsix *.vsix .vscode-test test/__pycache__ scripts/__pycache__

clean-intermediates:
	rm -rf out .vscode-test test/__pycache__ scripts/__pycache__
