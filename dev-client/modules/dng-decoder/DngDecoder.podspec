require "json"

package = JSON.parse(File.read(File.join(__dir__, "package.json")))

# The C++ colour core (parser, demosaic, colour pipeline, median-cut) lives in
# the standalone native-color-core repo, pinned by dev-client/native-core.version
# and pulled into dev-client/vendor by scripts/fetch-native-core.sh. That script
# also copies the xcframework into this pod's dir (CocoaPods only vendors
# frameworks from inside the pod root).
vendor      = File.join(__dir__, "..", "..", "vendor", "native-color-core")
xcframework = File.join(__dir__, "ColorCore.xcframework")
prebuilt    = File.directory?(xcframework)

Pod::Spec.new do |s|
  s.name         = "DngDecoder"
  s.version      = package["version"]
  s.summary      = package["description"]
  s.homepage     = "https://github.com/techmatters/terraso-mobile-client"
  s.license      = "AGPL-3.0"
  s.authors      = "Technology Matters"

  s.platforms    = { :ios => min_ios_version_supported }
  s.source       = { :git => "https://github.com/techmatters/terraso-mobile-client.git", :tag => "#{s.version}" }

  # The C ABI header the Swift shim calls through is staged in-root at
  # ios/core-headers by fetch-native-core.sh. CocoaPods only maps public headers
  # from inside the pod root into the pod's clang module, which is how Swift sees
  # the extern "C" declarations (no manual bridging header). Both build modes use
  # this same in-root header; they differ only in where the *symbols* come from.
  common_sources = ["ios/**/*.{swift}", "ios/**/*.{m,mm}", "ios/core-headers/*.{h,hpp}"]

  if prebuilt
    # Normal build: link the prebuilt static-lib xcframework (device + simulator
    # slices) and compile ONLY the Swift/ObjC++ shims — the core is not built here.
    s.vendored_frameworks = "ColorCore.xcframework"
    s.source_files = common_sources
  else
    # Local core development: compile the core from a source checkout at
    # vendor/native-color-core/cpp (submodule, or NATIVE_CORE_SRC=1 so the fetch
    # skips the artifact download). Still exposes the in-root header for Swift —
    # populate ios/core-headers from the checkout's cpp/*.h when setting this up.
    s.source_files = common_sources + ["../../vendor/native-color-core/cpp/**/*.{c,cpp}"]
  end

  s.public_header_files = ["ios/core-headers/DngDecoderC.h"]

  s.pod_target_xcconfig = {
    "HEADER_SEARCH_PATHS" => "\"$(PODS_TARGET_SRCROOT)/ios/core-headers\""
  }

  load 'nitrogen/generated/ios/DngDecoder+autolinking.rb'
  add_nitrogen_files(s)

  s.dependency 'React-jsi'
  s.dependency 'React-callinvoker'
  install_modules_dependencies(s)
end
