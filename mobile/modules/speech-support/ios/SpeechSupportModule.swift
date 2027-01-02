import AVFoundation
import ExpoModulesCore
import Speech

/// What expo-speech-recognition doesn't expose on iOS.
public class SpeechSupportModule: Module {
  public func definition() -> ModuleDefinition {
    Name("SpeechSupport")

    /// Whether this language can be recognized without sending audio off the phone.
    AsyncFunction("onDevice") { (locale: String) -> Bool in
      SFSpeechRecognizer(locale: Locale(identifier: locale))?.supportsOnDeviceRecognition ?? false
    }

    /// iOS mutes haptics while the microphone is open unless the app asks for them.
    Function("allowHaptics") {
      try? AVAudioSession.sharedInstance().setAllowHapticsAndSystemSoundsDuringRecording(true)
    }
  }
}
