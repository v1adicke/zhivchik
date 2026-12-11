import { supportsTools, webSearchEnabled } from "./ai/model-registry";
import { buildSystemPrompt } from "./ai/prompts";
import { setConfig, withTelegramName } from "./config";
import { buildTextProtocolPrompt } from "./tools";
import { unpromptedPossible } from "./unprompted";
import { ConfigError, loadConfig } from "./config/load";
import { loadPlugins } from "./plugins";

const dir = process.argv[2] ?? process.env.CONFIG_DIR ?? "config";

try {
  const config = withTelegramName(await loadConfig(dir), "Бот");
  setConfig(config);

  const tools = supportsTools(config.defaultModel);
  const webSearch = webSearchEnabled(config.defaultModel);
  const group = { chatType: "supergroup", chatTitle: "Чат" };
  const actions = tools ? "" : `\n\n${buildTextProtocolPrompt([])}`;
  const prompts: Array<[string, string]> = [
    [
      "личка",
      buildSystemPrompt({
        config,
        userName: "Собеседник",
        chatType: "private",
        tools,
        textProtocol: !tools,
        webSearch,
      }) + actions,
    ],
    [
      "группа",
      buildSystemPrompt({
        config,
        userName: "Собеседник",
        ...group,
        tools,
        textProtocol: !tools,
        webSearch,
      }) + actions,
    ],
  ];
  if (unpromptedPossible(config)) {
    prompts.push([
      "незваный",
      buildSystemPrompt({
        config,
        userName: "Собеседник",
        ...group,
        unprompted: true,
        tools: true,
        textProtocol: false,
      }),
    ]);
  }

  const plugins = await loadPlugins(dir);
  if (plugins.length > 0) {
    prompts.push(["плагины", plugins.map((plugin) => plugin.name).join("\n")]);
  }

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
