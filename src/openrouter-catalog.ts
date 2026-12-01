export type CatalogModel = {
  id: string;
  name: string;
  vision: boolean;
  tools: boolean;
  reasoning: boolean;
};

type RawModel = {
  id: string;
  name?: string;
  architecture?: { input_modalities?: string[] };
  supported_parameters?: string[];
};

// без output_modalities=all каталог не отдаёт модели картинок и голоса
const CATALOG_URL = "https://openrouter.ai/api/v1/models?output_modalities=all";
const CACHE_MS = 10 * 60 * 1000;

let cache: { at: number; models: Map<string, CatalogModel> } | null = null;

export function clearCatalogCache(): void {
  cache = null;
}

function toModel(raw: RawModel): CatalogModel {
  const parameters = raw.supported_parameters ?? [];
  return {
    id: raw.id,
    name: raw.name ?? raw.id,
    vision: raw.architecture?.input_modalities?.includes("image") ?? false,
    tools: parameters.includes("tools"),
    reasoning: parameters.includes("reasoning"),
  };
}

async function fetchCatalog(): Promise<Map<string, CatalogModel>> {
  const response = await fetch(CATALOG_URL);
  if (!response.ok) {
    throw new Error(`каталог OpenRouter ответил ${response.status}`);
  }
  const body = (await response.json()) as { data?: RawModel[] };
  return new Map((body.data ?? []).map((raw) => [raw.id, toModel(raw)]));
}

export async function lookupModel(
  id: string,
): Promise<CatalogModel | undefined> {
  if (!cache || Date.now() - cache.at > CACHE_MS) {
    cache = { at: Date.now(), models: await fetchCatalog() };
  }
  return cache.models.get(id);
}
