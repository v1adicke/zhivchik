import { supportsTools } from "./ai/model-registry";
import { buildSystemPrompt } from "./ai/prompts";
import { setConfig, withTelegramName } from "./config";
import { ConfigError, loadConfig } from "./config/load";

const dir = process.argv[2] ?? process.env.CONFIG_DIR ?? "config";

try {
  const config = withTelegramName(await loadConfig(dir), "Бот");
  setConfig(config);

  const tools = supportsTools(config.defaultModel);
  const group = { chatType: "supergroup", chatTitle: "Чат" };
  const prompts: Array<[string, string]> = [
    [
      "личка",
      buildSystemPrompt({
        config,
        userName: "Собеседник",
        chatType: "private",
        tools,
        textProtocol: !tools,
      }),
    ],
    [
      "группа",
      buildSystemPrompt({
        config,
        userName: "Собеседник",
        ...group,
        tools,
        textProtocol: !tools,
      }),
    ],
    [
      "незваный",
      buildSystemPrompt({
        config,
        userName: "Собеседник",
        ...group,
        unprompted: true,
        tools: true,
        textProtocol: false,
      }),
    ],
  ];

  console.log(
    prompts
      .map(([title, prompt]) => `=== ${title} ===\n${prompt}`)
      .join("\n\n"),
  );
} catch (error) {
  if (!(error instanceof ConfigError)) {
    throw error;
  }
  console.error(error.message);
  process.exit(1);
}
