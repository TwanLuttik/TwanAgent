Pod::Spec.new do |s|
  s.name           = 'SpeechSupport'
  s.version        = '1.0.0'
  s.summary        = 'Per-language speech recognition support'
  s.description    = 'Per-language speech recognition support'
  s.license        = 'UNLICENSED'
  s.author         = 'TwanAgent'
  s.homepage       = 'https://docs.expo.dev/modules/'
  s.platforms      = { :ios => '16.4' }
  s.swift_version  = '5.9'
  s.source         = { git: '' }
  s.static_framework = true
  s.dependency 'ExpoModulesCore'
  s.frameworks     = 'Speech', 'AVFoundation'
  s.source_files   = '**/*.swift'
  s.pod_target_xcconfig = { 'DEFINES_MODULE' => 'YES' }
end
