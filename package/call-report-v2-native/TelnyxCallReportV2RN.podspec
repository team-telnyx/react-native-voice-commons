require 'json'
require 'fileutils'
package = JSON.parse(File.read(File.join(__dir__, 'package.json')))

Pod::Spec.new do |s|
  s.name = 'TelnyxCallReportV2RN'
  s.version = package['version']
  s.summary = 'Local candidate Nitro adapter for shared Telnyx call report V2'
  s.homepage = 'https://github.com/team-telnyx/react-native-voice-commons'
  s.license = 'MIT'
  s.authors = 'Telnyx'
  s.platforms = { :ios => '14.0' }
  s.source = { :git => 'https://github.com/team-telnyx/react-native-voice-commons.git' }
  s.swift_version = '5.9'
  s.source_files = ['ios/**/*.{swift,h,m,mm}', 'nitrogen/generated/shared/**/*.{hpp,cpp}', 'nitrogen/generated/ios/**/*.{swift,hpp,cpp}']
  s.prefix_header_contents = '#ifdef __OBJC__
#import <TelnyxSharedModule/TelnyxSharedModule.h>
#endif'
  s.static_framework = true
  candidate = ENV['TELNYX_V2_XCFRAMEWORK']
  if candidate && !candidate.empty?
    raise "Local V2 override rejected: TELNYX_V2_XCFRAMEWORK=#{candidate} is not a directory" unless File.directory?(candidate)
    # CocoaPods rejects absolute vendored_frameworks patterns. Keep one ignored local
    # symlink, preserving private candidate binaries outside the package archive.
    candidate = File.expand_path(candidate)
    artifacts = File.join(__dir__, 'LocalArtifacts')
    FileUtils.mkdir_p(artifacts)
    relative = File.join('LocalArtifacts', File.basename(candidate))
    linked = File.join(__dir__, relative)
    raise "Refusing to replace non-symlink candidate artifact: #{linked}" if File.exist?(linked) && !File.symlink?(linked)
    if File.symlink?(linked)
      if File.expand_path(File.readlink(linked), File.dirname(linked)) != candidate
        File.unlink(linked)
        File.symlink(candidate, linked)
      end
    else
      File.symlink(candidate, linked)
    end
    s.vendored_frameworks = relative
  else
    # Published shared module 0.2.10 is the default V2 source.
    s.dependency 'TelnyxSharedModule', '0.2.10'
  end
  s.dependency 'NitroModules', '= 0.16.0'
  if respond_to?(:install_modules_dependencies, true)
    install_modules_dependencies(s)
  else
    s.dependency 'React-Core'
  end
  load File.join(__dir__, 'nitrogen/generated/ios/TelnyxCallReportV2RN+autolinking.rb')
  add_nitrogen_files(s)
  s.pod_target_xcconfig = { 'DEFINES_MODULE' => 'YES', 'SWIFT_OBJC_INTEROP_MODE' => 'objcxx', 'CLANG_CXX_LANGUAGE_STANDARD' => 'c++20' }
end
