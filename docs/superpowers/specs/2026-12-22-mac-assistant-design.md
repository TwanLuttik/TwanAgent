# Mac assistant design

The Mac assistant is a floating pill inside TwanAgent. It is not a project chat. It listens while it is open, shows its reply on the card, and remembers that reply next time. It stays off until the user opts in and the Skyfall model file is on disk.

This is Mac-only: Apple silicon and macOS 27 or later. Other platforms do not show the shortcut or the settings controls as available.

## What the user sees

A keybind, Command-Shift-Space, shows the pill. It stays up until the user closes it or says goodbye. The card shows the assistant reply, the next action, and Allow once, Always allow, or Just show me. Sending, deleting, paying, and the same class of action always ask, even after Always allow. A spoken yes allows the current request once.

Replies are saved in the assistant's own store. The next session can use them. They are not written into a project chat.

## Who does the work

Clear requests are performed on the Mac after you allow them. "Click Save" finds that control in the front app and presses it. "Type …", "press return", and "scroll up" or "scroll down" do those actions. A vague request is still refused, because the Skyfall Gemma file is downloaded but LiteRT is not running in this build, so the assistant will not invent a click.

Opening or launching an app does not need the model. After the user allows it, TwanAgent runs `open -a`.

Writing a file or code uses the model chosen in Settings. The turn runs with TwanAgent's existing tools. The default folder is the assistant's own folder. A named project is used only when the user names one. The pill shows the reply and short status. It does not open a project chat.

## Storage

- Setting `assistant.opt_in`: `1` when the shortcut is live.
- Setting `assistant.coding_model`: the model id used for file and code work.
- Setting `assistant.grants`: JSON map of app name to `always`.
- `<data_dir>/assistant/session.json`: the saved card messages, capped at 200.
- `<data_dir>/assistant/workspace`: the default folder for file and code work.
- `<data_dir>/assistant/models/gemma-4-E2B-skyfall_coreai_4k.litertlm`: the pinned Skyfall model, 3193123456 bytes, sha256 `205e18aeb786ebbc435af080a42545948f90e974969baae90482993c3fc57278`.

The assistant folder is allowed for tool calls in memory. It is not added to the project list.

## Listening

While the pill is open and the model file is ready, the microphone stays on. A quiet gap ends the utterance. The existing on-device speech model turns that clip into text. The pill also accepts typed text.

## Out of this slice

Vision grounding and Parakeet speech stay out until the Skyfall LiteRT runtime is bundled. A request that is not a named click, key, scroll, or typed text is refused instead of guessed.
