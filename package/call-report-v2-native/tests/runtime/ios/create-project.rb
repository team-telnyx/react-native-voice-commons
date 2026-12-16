require 'xcodeproj'
root = File.expand_path(__dir__)
project = Xcodeproj::Project.new(File.join(root, 'V2Probe.xcodeproj'))
target = project.new_target(:application, 'V2Probe', :ios, '15.1')
target.build_configurations.each do |config|
  config.build_settings['PRODUCT_BUNDLE_IDENTIFIER'] = 'com.telnyx.v2jsiprobe'
  config.build_settings['GENERATE_INFOPLIST_FILE'] = 'YES'
  config.build_settings['INFOPLIST_KEY_UILaunchScreen_Generation'] = 'YES'
  config.build_settings['CODE_SIGNING_ALLOWED'] = 'NO'
  config.build_settings['CLANG_CXX_LANGUAGE_STANDARD'] = 'c++20'
end
%w[main.m AppDelegate.mm].each { |file| target.source_build_phase.add_file_reference(project.main_group.new_file(file)) }
project.main_group.new_file('AppDelegate.h')
target.resources_build_phase.add_file_reference(project.main_group.new_file('index.ios.bundle')).tap do |build_file|
  # The build copies the shared bundle under its existing file name; ObjC loads it below.
end
project.save
scheme = Xcodeproj::XCScheme.new
scheme.add_build_target(target)
scheme.set_launch_target(target)
scheme.save_as(project.path, 'V2Probe', true)
