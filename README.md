# Understudy

Roleplay and world-building with any character, on your own computer or phone, using the AI you choose.

## Start it on a Windows PC

Double-click `Understudy.exe`. It opens in your browser. Go to Settings and connect an AI. Keep the small black window open while you use it, and close that window to stop.

Windows may say it protected your PC, because the program is not signed by a registered publisher. Choose More info, then Run anyway.

Your library is saved in `%APPDATA%\Understudy`, so you can replace the program with a newer one and keep everything. If a `data` folder from the zip version sits beside the program, it uses that instead.

## Start it on a Mac or Linux, or from the source

1. Install Node.js (the LTS version) from https://nodejs.org.
2. Run `start-mac-linux.command`, or `start-windows.bat` on Windows.

## Connect an AI

- **On your computer, free:** install Ollama, LM Studio or [Strata](https://github.com/Niko1221/Strata), download a model, and start it. Understudy finds it in Settings. Bigger models stay in character better.
- **With an API key:** Anthropic, OpenAI, OpenRouter, Google Gemini, Mistral, DeepSeek, or anything that works like the OpenAI API. These services charge for use.

## Use it on an iPhone

**Sharing your computer's library and AI.** In Settings on the computer, turn on phone access and scan the code. In Safari choose Share, then Add to Home Screen. The phone must be on the same Wi-Fi, and the computer must be awake with Understudy running.

**On its own, anywhere.** The `public` folder is a complete app. This repository can host it: in Settings, Pages, set Source to GitHub Actions, then run the "Host the phone app" workflow from the Actions tab. After that, every push to `main` updates it. GitHub Free hosts sites from public repositories only.

To host it elsewhere instead: put the contents of `public` on any web host with an https:// address, open that address in Safari, and choose Share, then Add to Home Screen. Everything, including your API key, is kept on the phone; the host only holds the app's files. This way needs iOS 17.4 or newer and a service with an API key. It cannot use AI on your computer.

The two do not sync by themselves. Use Save a backup on one and Restore on the other.

## Watch characters play together

Start a scene and choose "I will watch and direct", then pick the characters. Press Play for 1, 3, 5 or 10 turns. Type something to make it happen in the story, such as "the lights go out". Under Direction, You play lets you step into a role or back out at any time. Every turn is one request to your AI, so long runs cost more on paid services.

## Start with an empty stage

A scene needs no characters, world or plan. Press Empty stage on the first page, then press Play and the AI sets a scene and brings people in, or write how it should begin. You can add characters or step into a role later under Direction.

## Move one thing to another device with a code

Open a character, world or scenario and press Get code. For a scene, press Get code beside it in the list, or under Direction. On the other device, press Use a code and paste it.

The code holds the whole item as saved, including portraits unless you leave them out, and the characters and world it needs. There is no account or server involved, so codes are long, and anyone who has one can read it. Save it as a file if a messaging app cuts it off. Adding a code never replaces or deletes anything. API keys and drawn pictures are never included. To move everything at once, use Save a backup in Settings.

## Pictures

Connect an image service in Settings: OpenRouter, OpenAI, a similar service, or Stable Diffusion on your computer (AUTOMATIC1111 or Forge, started with `--api`). Pictures are off in every scene until you allow them there. Then press Draw this under a turn. Each scene has its own limit, 10 unless you change it. Pictures are never explicit, are not available while explicit content is on, and are never made of real people.

## Dice, stats and items

Off until you turn it on, scene by scene: tick the box when you start a scene, or open Direction. Everyone gets health, stats and things to carry. Set them by hand or press Let the AI set these up.

- The app rolls the dice and keeps every count. The AI only tells the story.
- Things get used up. Shots spend ammunition, food gets eaten, and the AI can decide that something broke or ran out. If the AI forgets to count a shot, the app counts it, as long as the character carries one clear kind of ammunition for it.
- Try again, Delete and Branch here put items and health back to where they were.

## Tune how someone talks

Under a character's latest line, press Sounds right or Sounds off. For a line that is off, you can write what they would say. The character remembers it in every scene, and you can undo it on the character's page. For older turns, press Rate lines.

## Talk instead of typing

Press Speak. It uses your browser's speech recognition, which may send the sound to the browser's maker. If your browser has none, connect a speech service in Settings. iPhone Home Screen apps usually need that, or the microphone key on the keyboard. A phone paired to a computer has to use the keyboard's key.

## Cost

Direction shows what a scene has cost so far, and Settings shows each month. These are estimates from the token counts services report. Prices for Anthropic are built in, OpenRouter reports its own, and for other services you can enter the price under Edit, More options. AI on your computer is free.

## Backups

The app copies your library once a day when you use it, and before you delete something. Open a copy in Settings to bring things back. Nothing you have now is replaced. Pictures and API keys are not included.

On an iPhone these copies live inside the app, so deleting the app deletes them too. Press Save a backup now and then to keep one in Files.

## Strata

On a computer, start a model in Strata and open Settings in Understudy, which finds it. On a phone, link to that computer: turn on phone access in Understudy there and scan the code. Strata does not take requests straight from a phone app.

## Writing tips

- Put `*actions*` in asterisks and write speech as plain text.
- Write `((like this))` to talk to the AI out of character.
- Press Let them act with an empty box and the scene continues without you.
- For a character from an existing story, fill in the story title and its Fandom wiki. The AI then works from real reference text.

## Adult content

Off by default. When it is on in Settings, you still choose it for each scene, and it works only if every character is marked as an adult, nobody is a real person, and the connection allows it. Anthropic connections are never used for it.

## Where things are

- The library folder (`%APPDATA%\Understudy` for the Windows program, `data/` otherwise) holds your library, scenes and API keys as plain files. Keep it private.
- `public/core/` is the app itself. `prompts.js` holds all the instructions given to the AI.
- `npm test` runs the tests.
- `npm install`, then `npm run build`, makes `dist/Understudy.exe`.
