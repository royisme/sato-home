// The device channel's tools (`device_set_wake_phrase`, k-wakephrase-1; `device_play_audio` and
// `device_stop_audio`, k-devplay-1), offered deferred through the tool catalog when the device
// listener is enabled.
//
// Callers: `channels/device/device-channel.ts`, tests.

import { defineTool } from "@earendil-works/pi-durable";
import { obj, str } from "@earendil-works/pi-schema";
import { checkSafePath } from "../../agent/deliverables";
import type { ChannelTools } from "../channel-tools";
import type { DeviceSound } from "../voice/media-output";
import type { DeviceWake } from "./device-wake";

export const DEVICE_SET_WAKE_PHRASE_DESCRIPTION =
  "Sets the phrase the room audio board listens for while its microphone is closed. Hearing the phrase opens the microphone, as the board's button does. The board wakes only on the one phrase its trained wake-word model knows, and it compares the phrase you give with that phrase letter for letter: give it exactly as the model spells it, in lowercase letters with words separated by one space, at most 63 characters, and not respelled. An empty phrase leaves only the button. The board refuses any other phrase and keeps the one it holds, because a new phrase needs a newly trained model in the board's firmware. The board reports only the phrase it holds, so while it holds none, nothing it reports names its model's phrase. A board in the room gets the phrase at once, and a board that is not gets it when it joins; the host card states the phrase the board last reported, and a refusal. Any voice that says the phrase wakes the board. While the microphone is open the board sends the room's sound to the host; it closes 15 s after the last speech and the last reply. Returns the phrase that was kept and whether a board in the room was sent it.";

export const DEVICE_PLAY_AUDIO_DESCRIPTION =
  "Plays one audio file through the speaker of the room audio board and returns at once. path is relative to your run directory; a path outside it is not played. The host decodes the file with ffmpeg, so any format ffmpeg reads works. It plays once to its end, in mono, at the board's own volume, and the host changes nothing in it: its length, its loudness and its fades are in the file. One sound plays at a time, and a new one replaces it. The sound is not your speech: your conversations stay free while it plays, your spoken words on the board pause it and it goes on after them, and it does not open the board's microphone, so the owner wakes the board with the wake phrase or the button to speak. While the board's microphone is open the sound plays about 20 dB quieter, and it returns to full loudness when the microphone closes. It ends at the file's end, at device_stop_audio, when the board leaves the room or when the host restarts. Quiet hours do not hold it. Returns whether the sound started, or why not.";

export const DEVICE_STOP_AUDIO_DESCRIPTION =
  "Stops the sound that device_play_audio started on the room audio board. Returns the name of the file that was playing, or that nothing was playing.";

export type DeviceAudioDeps = {
  sound(): DeviceSound | undefined;
  homeRoot: string;
};

const text = (value: string) => ({ output: [{ type: "text" as const, text: value }] });

export function createDeviceTools(
  wake: Pick<DeviceWake, "set" | "validPhrase">,
  audio: DeviceAudioDeps,
): Omit<ChannelTools, "card"> {
  return {
    channel: "device",
    tools: () => [
      defineTool({
        name: "device_set_wake_phrase",
        description: DEVICE_SET_WAKE_PHRASE_DESCRIPTION,
        parameters: obj({
          phrase: str(),
        }),
        replay: "unsafe",
        execute: async (input: { phrase: string }) => {
          if (!wake.validPhrase(input.phrase)) {
            return text(
              "Not kept: the phrase must be lowercase letters, words separated by one space, at most 63 characters, or empty.",
            );
          }
          const sent = wake.set(input.phrase);
          const head =
            input.phrase === ""
              ? "Kept no phrase: only the button wakes the board."
              : `Kept "${input.phrase}".`;
          const tail = sent
            ? "A board in the room was sent it; the host card states the phrase the board reports."
            : "No board is in the room; it gets the phrase when it joins.";
          return text(`${head} ${tail}`);
        },
      }),
      defineTool({
        name: "device_play_audio",
        description: DEVICE_PLAY_AUDIO_DESCRIPTION,
        parameters: obj({ path: str() }),
        replay: "unsafe",
        execute: async (input: { path: string }) => {
          const checked = checkSafePath(audio.homeRoot, input.path, "your home directory");
          if ("refused" in checked) return text(`Not played: ${checked.refused}.`);
          const target = audio.sound();
          if (target === undefined) return text("Not played: no board is in the room.");
          const res = await target.play(checked.real, checked.name);
          if (!res.ok) return text(`Not played: ${res.reason}.`);
          if (res.pending) return text(`Started ${checked.name}; no audio was decoded in the first 300 ms.`);
          if (res.replaced !== undefined) {
            return text(`Playing ${checked.name} on the board. It replaced ${res.replaced}.`);
          }
          return text(`Playing ${checked.name} on the board.`);
        },
      }),
      defineTool({
        name: "device_stop_audio",
        description: DEVICE_STOP_AUDIO_DESCRIPTION,
        parameters: obj({}),
        replay: "unsafe",
        execute: async () => {
          const stopped = audio.sound()?.stop();
          return text(stopped === undefined ? "Nothing was playing." : `Stopped ${stopped}.`);
        },
      }),
    ],
  };
}
