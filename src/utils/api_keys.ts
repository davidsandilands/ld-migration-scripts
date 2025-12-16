interface ApiKeys {
  source_account_api_key: string;
  destination_account_api_key: string;
  posthog_api_key?: string;
}

let cachedApiKeys: ApiKeys | null = null;

export async function loadApiKeys(): Promise<ApiKeys> {
  if (cachedApiKeys !== null) {
    return cachedApiKeys;
  }

  try {
    const configPath = new URL("../../config/api_keys.json", import.meta.url);
    const configText = await Deno.readTextFile(configPath);
    const keys = JSON.parse(configText) as ApiKeys;
    cachedApiKeys = keys;
    return keys;
  } catch (error) {
    console.error("Error loading API keys:", error instanceof Error ? error.message : String(error));
    console.error("Please ensure config/api_keys.json exists with valid API keys");
    Deno.exit(1);
  }
}

export async function getSourceApiKey(): Promise<string> {
  const keys = await loadApiKeys();
  return keys.source_account_api_key;
}

export async function getDestinationApiKey(): Promise<string> {
  const keys = await loadApiKeys();
  return keys.destination_account_api_key;
}

export async function getPostHogApiKey(): Promise<string> {
  // First check environment variable
  const envKey = Deno.env.get("POSTHOG_KEY");
  if (envKey) {
    return envKey.trim();
  }
  
  // Fall back to config file
  try {
    const keys = await loadApiKeys();
    if (keys.posthog_api_key) {
      return keys.posthog_api_key;
    }
  } catch (error) {
    // Config file might not have posthog_api_key, that's ok
  }
  
  console.error("❌ Error: PostHog API key required.");
  console.error("   Provide via:");
  console.error("   - POSTHOG_KEY environment variable: export POSTHOG_KEY=YOUR_KEY");
  console.error("   - Or add 'posthog_api_key' to config/api_keys.json");
  Deno.exit(1);
} 
