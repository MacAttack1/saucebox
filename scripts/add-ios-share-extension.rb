# Adds the "Saucebox" share-sheet extension target to the Capacitor iOS project.
# Run after `npx cap add ios`:  ruby scripts/add-ios-share-extension.rb
require 'xcodeproj'
require 'fileutils'

root = File.expand_path('..', __dir__)
proj_path = File.join(root, 'ios', 'App', 'App.xcodeproj')
project = Xcodeproj::Project.open(proj_path)
name = 'SauceboxShare'

if project.targets.any? { |t| t.name == name }
  puts 'Share extension already added.'
  exit 0
end

app = project.targets.find { |t| t.name == 'App' } or abort('App target not found')
app_bundle_id = app.build_configurations.first.build_settings['PRODUCT_BUNDLE_IDENTIFIER'] || 'com.macattack1.saucebox'
deploy = app.build_configurations.first.build_settings['IPHONEOS_DEPLOYMENT_TARGET'] || '14.0'

# Copy sources into the iOS project
dest = File.join(root, 'ios', 'App', name)
FileUtils.mkdir_p(dest)
%w[ShareViewController.swift Info.plist].each { |f| FileUtils.cp(File.join(root, 'ios-share-extension', f), dest) }

ext = project.new_target(:app_extension, name, :ios, deploy)
group = project.main_group.find_subpath(name, true)
group.set_source_tree('<group>')
group.set_path(name)
swift_ref = group.new_reference('ShareViewController.swift')
group.new_reference('Info.plist')
ext.add_file_references([swift_ref])

ext.build_configurations.each do |c|
  s = c.build_settings
  s['PRODUCT_BUNDLE_IDENTIFIER'] = "#{app_bundle_id}.share"
  s['INFOPLIST_FILE'] = "#{name}/Info.plist"
  s['PRODUCT_NAME'] = '$(TARGET_NAME)'
  s['SWIFT_VERSION'] = '5.0'
  s['TARGETED_DEVICE_FAMILY'] = '1,2'
  s['IPHONEOS_DEPLOYMENT_TARGET'] = deploy
  s['MARKETING_VERSION'] = app.build_configurations.first.build_settings['MARKETING_VERSION'] || '1.0'
  s['CURRENT_PROJECT_VERSION'] = app.build_configurations.first.build_settings['CURRENT_PROJECT_VERSION'] || '1'
  s['GENERATE_INFOPLIST_FILE'] = 'NO'
  s['SKIP_INSTALL'] = 'YES'
  s['CODE_SIGN_STYLE'] = 'Automatic'
  s['APPLICATION_EXTENSION_API_ONLY'] = 'YES' # needed to hand the link to the main app
  s['LD_RUNPATH_SEARCH_PATHS'] = ['$(inherited)', '@executable_path/Frameworks', '@executable_path/../../Frameworks']
end

# Build the extension with the app and embed it in App.app/PlugIns
app.add_dependency(ext)
embed = app.new_copy_files_build_phase('Embed Foundation Extensions')
embed.dst_subfolder_spec = '13' # PlugIns
bf = embed.add_file_reference(ext.product_reference, true)
bf.settings = { 'ATTRIBUTES' => ['RemoveHeadersOnCopy'] }

project.save
puts "Added #{name} share extension (#{app_bundle_id}.share)"
