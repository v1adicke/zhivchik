const TAG = /[[<]([a-z][a-z -]*)[\]>]/gi;
const SOUND =
  /^(laugh|chuckle|giggle|sigh|gasp|cry|sob|scream|shout|cough|yawn|whisper)/;

function replaceTags(text: string, replace: (tag: string) => string): string {
  return text
    .replace(TAG, (_, tag: string) => replace(tag.toLowerCase()))
    .replace(/ {2,}/g, " ")
    .trim();
}

// модель копирует из истории старые теги вида [short pause],
// а Gemini 3.8 незнакомое читает вслух
export function toSpeechInput(text: string): string {
  return replaceTags(text, (tag) => {
    if (tag.includes("pause")) {
      return "...";
    }
    const sound = SOUND.exec(tag)?.[1];
    if (!sound) {
      return "";
    }
    return sound === "whisper" ? "<whispers>" : `<${sound}>`;
  });
}

export function withoutVoiceTags(text: string): string {
  return replaceTags(text, () => "");
}
