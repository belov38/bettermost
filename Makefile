# Bettermost monorepo entry points.
#
# Every component pins its own toolchain in a mise.toml (Go, Node, Ruby), so all
# commands run through `mise exec` inside the component directory.
#
#   make setup          install toolchains and dependencies for every component
#   make test           run every test suite
#   make test-<name>    run one suite: server, webapp, mobile, desktop, calls, push-proxy, harness-runner
#   make build          build everything that can be built on this machine
#   make build-ios-sim  build the iOS app for the simulator (macOS + Xcode, ad-hoc signed)
#   make build-android  build the Android debug APK (needs the Android SDK, see README)
#   make tag-stable VERSION=vX.Y.Z  tag the newest nightly's commit as a stable version
#   make release VERSION=vX.Y.Z  build, sign and publish a tagged release (see release/README.md)
#
# Server tests need Docker (Postgres, MinIO, ...). If host port 5432 is taken,
# see "Server tests" in README.md.

ROOT := $(abspath .)
MISE := mise exec --

.PHONY: help setup setup-server setup-webapp setup-mobile setup-desktop setup-calls setup-push-proxy setup-harness-runner \
	test test-server test-server-quick test-webapp test-mobile test-desktop test-calls test-push-proxy test-harness-runner \
	build build-server build-webapp build-desktop build-calls build-push-proxy build-harness-runner build-ios-sim setup-ios \
	setup-android build-android check release tag-stable

help:
	@sed -n 's/^#   //p' $(firstword $(MAKEFILE_LIST))

## ---- setup -------------------------------------------------------------

setup: setup-server setup-webapp setup-mobile setup-desktop setup-calls setup-push-proxy setup-harness-runner

setup-server:
	cd server && mise install && rm -f go.work go.work.sum && $(MISE) $(MAKE) setup-go-work BUILD_ENTERPRISE=false

setup-webapp:
	cd webapp && mise install && $(MISE) npm ci

# mobile: native steps (CocoaPods) are skipped here; see `make -C mobile` docs / npm run pod-install.
setup-mobile:
	cd mobile && mise install && $(MISE) npm ci --ignore-scripts && $(MISE) npx patch-package \
		&& sed '/^if \[\[ "$$OSTYPE" == "darwin"\* \]\]; then/,/^fi$$/d' scripts/postinstall.sh | $(MISE) bash

setup-desktop:
	cd desktop && mise install && $(MISE) npm ci

setup-calls:
	cd plugins/calls && mise install && rm -f go.work go.work.sum \
		&& $(MISE) go work init . ./server/public ./build && $(MISE) $(MAKE) apply
	cd plugins/calls/standalone && $(MISE) npm ci
	cd plugins/calls/webapp && $(MISE) npm ci

setup-push-proxy:
	cd push-proxy && mise install && $(MISE) go mod download

setup-harness-runner:
	cd harness-runner && mise install && $(MISE) npm ci

## ---- tests -------------------------------------------------------------

test: test-push-proxy test-harness-runner test-calls test-desktop test-mobile test-webapp test-server

test-server:
	cd server && $(MISE) $(MAKE) test-server BUILD_ENTERPRISE=false

# Packages that need no database: fast feedback loop.
test-server-quick:
	cd server && $(MISE) go test ./public/... ./channels/utils/... ./channels/app/imaging/...

test-webapp:
	cd webapp && $(MISE) npm run check-types && $(MISE) npm run test-ci

test-mobile:
	cd mobile && $(MISE) npm run tsc && $(MISE) npm run test:ci

test-desktop:
	cd desktop && $(MISE) npm run check-types && $(MISE) npm run test:unit

test-calls:
	cd plugins/calls && $(MISE) go test ./server/...
	cd plugins/calls/webapp && $(MISE) npm run check-types && $(MISE) npm run test-ci

test-push-proxy:
	cd push-proxy && $(MISE) go test ./...

test-harness-runner: build-harness-runner
	cd harness-runner && $(MISE) npm run typecheck && $(MISE) npm test

## ---- build -------------------------------------------------------------

build: build-server build-webapp build-desktop build-calls build-push-proxy build-harness-runner

build-server:
	cd server && $(MISE) go build -o bin/ ./cmd/mattermost ./cmd/mmctl

build-webapp:
	cd webapp && $(MISE) npm run build

# Unsigned macOS app in desktop/release/ (no Apple identity needed).
build-desktop:
	cd desktop && $(MISE) npm run build-prod \
		&& $(MISE) npx electron-builder --mac dir --publish=never -c.mac.identity=null

build-calls:
	cd plugins/calls && $(MISE) go build ./server/... && cd webapp && $(MISE) npm run build

build-push-proxy:
	cd push-proxy && $(MISE) go build -o bin/ ./...

build-harness-runner:
	cd harness-runner && $(MISE) npm run build

## ---- iOS (macOS only) ----------------------------------------------------

setup-ios:
	cd mobile && mise install && $(MISE) gem install bundler -v 2.5.11 && $(MISE) bundle install
	cd mobile/ios && RCT_NEW_ARCH_ENABLED=1 $(MISE) bundle exec pod install

# arm64 simulator build into mobile/ios/build. Ad-hoc signed (no Apple team needed):
# a fully unsigned build has no keychain entitlement and crashes at launch.
build-ios-sim: setup-ios
	cd mobile && xcodebuild -workspace ios/Mattermost.xcworkspace -scheme Mattermost \
		-configuration Debug -sdk iphonesimulator -destination "generic/platform=iOS Simulator" \
		-derivedDataPath ios/build CODE_SIGN_IDENTITY=- CODE_SIGNING_ALLOWED=YES CODE_SIGNING_REQUIRED=NO \
		DEVELOPMENT_TEAM= ARCHS=arm64 ONLY_ACTIVE_ARCH=YES build

## ---- Android -------------------------------------------------------------

ANDROID_SDK_PACKAGES := "platform-tools" "platforms;android-36" "build-tools;36.0.0" \
	"ndk;27.1.12297006" "cmake;3.22.1" "emulator" "system-images;android-36;google_apis;arm64-v8a"

# Needs `brew install --cask android-commandlinetools` (provides sdkmanager).
# Firebase config is not in the repo; a placeholder is generated for local builds.
setup-android:
	cd mobile && mise install
	cd mobile && yes | $(MISE) sh -c 'sdkmanager --sdk_root="$$ANDROID_HOME" --licenses' >/dev/null
	cd mobile && $(MISE) sh -c 'sdkmanager --sdk_root="$$ANDROID_HOME" $(ANDROID_SDK_PACKAGES)' | grep -v '^\['
	cd mobile/android/app && test -f google-services.json || \
		cp google-services.json.example google-services.json

build-android: setup-android
	cd mobile/android && $(MISE) ./gradlew assembleDebug -PreactNativeArchitectures=arm64-v8a

## ---- release -------------------------------------------------------------

# Builds every artifact of a pushed tag in a clean worktree and publishes the GitHub
# release. Machine-specific signing settings: release/local.env (see local.env.example).
release:
	@release/release.sh $(VERSION)

# Promotes the newest published nightly (or FROM=<nightly tag>) to a stable tag.
tag-stable:
	@release/tag-stable.sh $(VERSION) $(FROM)
