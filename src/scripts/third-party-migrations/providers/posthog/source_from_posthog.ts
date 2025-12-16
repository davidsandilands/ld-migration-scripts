import yargs from "https://deno.land/x/yargs@v17.7.2-deno/deno.ts";
import * as Colors from "https://deno.land/std@0.149.0/fmt/colors.ts";
import { ensureDirSync } from "https://deno.land/std@0.149.0/fs/mod.ts";
import type { ImportFlag } from "../../../../types/deno.d.ts";
import type { PostHogFlag, PostHogApiResponse, PostHogFilters } from "./types.ts";
import { getPostHogApiKey } from "../../../../utils/api_keys.ts";

type PostHogRegion = "us" | "eu";
type PrefixType = "flag" | "project";

interface Arguments {
  projKey?: string;
  dryRun: boolean;
  region: PostHogRegion;
  projectPrefix?: string;
  flagPrefix?: string;
  stripPrefix?: boolean;
  environments?: string;
  prefixType?: PrefixType;
  primaryEnvironment?: string;
  skipEnvironments?: boolean;
}

/**
 * Extended flag structure with environment-specific data
 * Compatible with LD-to-LD migration format
 */
interface FlagWithEnvironments extends ImportFlag {
  environments?: Record<string, EnvironmentConfig>;
}

interface EnvironmentConfig {
  on: boolean;
  archived?: boolean;
  fallthrough?: {
    variation?: number;
    rollout?: {
      variations: Array<{ variation: number; weight: number }>;
    };
  };
  rules?: Array<{
    variation?: number;
    clauses: Array<{
      attribute: string;
      op: string;
      values: any[];
      negate?: boolean;
    }>;
    trackEvents?: boolean;
  }>;
  offVariation: number;
}

const inputArgs: Arguments = yargs(Deno.args)
  .alias("p", "projKey")
  .alias("d", "dry-run")
  .alias("r", "region")
  .alias("pp", "project-prefix")
  .alias("fp", "flag-prefix")
  .alias("sp", "strip-prefix")
  .alias("e", "environments")
  .alias("pt", "prefix-type")
  .alias("pe", "primary-environment")
  .alias("se", "skip-environments")
  .boolean("d")
  .boolean("sp")
  .boolean("se")
  .demandOption(["r"])
  .choices("r", ["us", "eu"])
  .choices("pt", ["flag", "project"])
  .describe("p", "PostHog project key or name (optional if only one project, or use --environments)")
  .describe("d", "Dry run mode - preview without exporting")
  .describe("r", "PostHog region: 'us' or 'eu' (required)")
  .describe("pp", "Project prefix pattern (e.g., 'prod-' or 'dev-') to fetch from multiple projects")
  .describe("fp", "Flag prefix pattern (e.g., 'prod-' or 'dev-') to filter flags by prefix")
  .describe("sp", "Strip prefix from flag keys when exporting (useful when migrating to LaunchDarkly environments)")
  .describe("e", "Comma-separated list of environments (e.g., 'prod,dev,uat'). Requires --prefix-type")
  .describe("pt", "Prefix type: 'flag' or 'project'. Required when using --environments")
  .describe("pe", "Primary environment to use for flag definitions (defaults to first environment)")
  .describe("se", "Skip environment-specific data, export flags only (simple ImportFlag format)")
  .parse() as Arguments;

/**
 * Determines the project identifier for output path
 * Uses project name if available, otherwise falls back to project ID or primary environment
 * Strips environment prefix when prefixType is "project"
 */
async function getProjectIdentifier(
  apiKey: string,
  region: PostHogRegion,
  projectId?: string,
  primaryEnv?: string,
  prefixType?: PrefixType
): Promise<string> {
  if (projectId) {
    // Try to get project name
    const projects = await fetchPostHogProjects(apiKey, region);
    const project = projects.find(p => 
      p.id === projectId || p.name.toLowerCase() === projectId.toLowerCase()
    );
    if (project) {
      let projectName = project.name.toLowerCase().replace(/[^a-z0-9-]/g, "-");
      
      // If prefix type is "project", strip the environment prefix from the project name
      if (prefixType === "project" && primaryEnv) {
        const prefix = `${primaryEnv}-`;
        if (projectName.startsWith(prefix)) {
          projectName = projectName.substring(prefix.length);
        }
      }
      
      return projectName;
    }
    // Fall back to project ID
    return projectId;
  }
  
  if (primaryEnv) {
    return primaryEnv;
  }
  
  return "posthog-export";
}

/**
 * Gets the PostHog API base URL based on region
 */
function getPostHogBaseUrl(region: PostHogRegion): string {
  switch (region) {
    case "us":
      return "https://us.posthog.com";
    case "eu":
      return "https://eu.posthog.com";
    default:
      throw new Error(`Invalid PostHog region: ${region}. Must be 'us' or 'eu'`);
  }
}

/**
 * Fetches all projects from PostHog API
 */
async function fetchPostHogProjects(
  apiKey: string,
  region: PostHogRegion
): Promise<Array<{ id: string; name: string }>> {
  const baseUrl = getPostHogBaseUrl(region);
  const headers = {
    "Authorization": `Bearer ${apiKey}`,
    "Content-Type": "application/json"
  };
  
  const url = `${baseUrl}/api/projects/`;
  
  try {
    const response = await fetch(url, { headers });
    
    if (!response.ok) {
      const errorText = await response.text().catch(() => response.statusText);
      throw new Error(
        `PostHog API error: ${response.status} ${response.statusText}. ${errorText}`
      );
    }
    
    const data: PostHogApiResponse<{ id: string; name: string }> | Array<{ id: string; name: string }> = await response.json();
    
    if (Array.isArray(data)) {
      return data;
    } else if (data.results) {
      return data.results;
    }
    
    return [];
  } catch (error) {
    throw new Error(
      `Failed to fetch PostHog projects: ${error instanceof Error ? error.message : String(error)}`
    );
  }
}

/**
 * Fetches all feature flags from PostHog API with pagination support
 */
async function fetchPostHogFlags(
  apiKey: string,
  projectId: string | undefined,
  region: PostHogRegion
): Promise<PostHogFlag[]> {
  const baseUrl = getPostHogBaseUrl(region);
  const headers = {
    "Authorization": `Bearer ${apiKey}`,
    "Content-Type": "application/json"
  };
  
  const allFlags: PostHogFlag[] = [];
  let nextUrl: string | null = projectId 
    ? `${baseUrl}/api/projects/${projectId}/feature_flags/`
    : `${baseUrl}/api/feature_flags/`;
  
  let pageCount = 0;
  const maxPages = 1000; // Safety limit to prevent infinite loops
  
  while (nextUrl && pageCount < maxPages) {
    try {
      const response = await fetch(nextUrl, { headers });
      
      if (!response.ok) {
        const errorText = await response.text().catch(() => response.statusText);
        throw new Error(
          `PostHog API error: ${response.status} ${response.statusText}. ${errorText}`
        );
      }
      
      const data: PostHogApiResponse<PostHogFlag> | PostHogFlag[] = await response.json();
      
      // Handle paginated response
      if (Array.isArray(data)) {
        // Non-paginated response (array of flags)
        allFlags.push(...data);
        break;
      } else if (data.results) {
        // Paginated response
        allFlags.push(...data.results);
        nextUrl = data.next || null;
        pageCount++;
        
        if (data.next) {
          // Small delay to respect rate limits (600 requests/minute = ~10 requests/second)
          await new Promise(resolve => setTimeout(resolve, 100));
        }
      } else {
        // Unexpected response format
        throw new Error("Unexpected PostHog API response format");
      }
    } catch (error) {
      if (error instanceof Error && error.message.includes("PostHog API error")) {
        throw error;
      }
      throw new Error(
        `Failed to fetch PostHog flags: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  }
  
  if (pageCount >= maxPages) {
    console.warn(Colors.yellow(`Warning: Reached maximum page limit (${maxPages}). Some flags may be missing.`));
  }
  
  return allFlags;
}

/**
 * Strips prefix from a flag key if stripPrefix is enabled
 */
function processFlagKey(key: string, prefix?: string, stripPrefix?: boolean): string {
  if (!prefix || !stripPrefix) {
    return key;
  }
  
  if (key.startsWith(prefix)) {
    return key.substring(prefix.length);
  }
  
  return key;
}

/**
 * Transforms PostHog flag format to LaunchDarkly ImportFlag format
 */
function transformPostHogToLD(
  postHogFlag: PostHogFlag,
  flagPrefix?: string,
  stripPrefix?: boolean
): ImportFlag {
  const kind = mapPostHogKindToLD(postHogFlag);
  const variations = mapPostHogVariationsToLD(postHogFlag);
  const originalKey = postHogFlag.key || postHogFlag.id?.toString() || "";
  const processedKey = processFlagKey(originalKey, flagPrefix, stripPrefix);
  
  return {
    key: processedKey,
    name: postHogFlag.name || originalKey,
    description: postHogFlag.description || "",
    kind,
    variations,
    defaultOnVariation: mapPostHogDefaultOn(postHogFlag, variations),
    defaultOffVariation: mapPostHogDefaultOff(postHogFlag, variations),
    tags: postHogFlag.tags || []
  };
}

/**
 * Maps PostHog flag type to LaunchDarkly flag kind
 * Determines kind based on variations: boolean flags have 2 boolean variations,
 * multivariate flags can have string/number/json variations
 */
function mapPostHogKindToLD(flag: PostHogFlag): "boolean" | "string" | "number" | "json" {
  // Check for multivariate variants (can be in variants array or filters.multivariate.variants)
  const variants = flag.variants || flag.filters?.multivariate?.variants || [];
  
  if (variants.length > 0) {
    // Check the type of the first variant value
    const firstVariant = variants[0];
    let value = firstVariant.value !== undefined ? firstVariant.value : firstVariant.key;
    
    // Parse string numbers to actual numbers if they look like numbers
    if (typeof value === "string" && /^-?\d+$/.test(value)) {
      const numValue = Number(value);
      if (!isNaN(numValue)) {
        value = numValue;
      }
    }
    
    const valueType = typeof value;
    if (valueType === "string") return "string";
    if (valueType === "number") return "number";
    if (valueType === "boolean") return "boolean";
    // For objects/arrays, use json
    return "json";
  }
  
  // Check for remote config payload (single payload flag)
  if (flag.filters?.payloads && Object.keys(flag.filters.payloads).length > 0) {
    const payloadValues = Object.values(flag.filters.payloads);
    if (payloadValues.length > 0) {
      let firstPayload = payloadValues[0];
      
      // Parse JSON strings if needed
      if (typeof firstPayload === "string") {
        // Try to parse as JSON if it looks like JSON
        if ((firstPayload.startsWith('"') && firstPayload.endsWith('"')) || 
            firstPayload.startsWith('{') || firstPayload.startsWith('[')) {
          try {
            firstPayload = JSON.parse(firstPayload);
          } catch {
            // If parsing fails, use as-is
          }
        }
      }
      
      const payloadType = typeof firstPayload;
      if (payloadType === "string") return "string";
      if (payloadType === "number") return "number";
      if (payloadType === "boolean") return "boolean";
      // For objects/arrays, use json
      return "json";
    }
  }
  
  // Default to boolean for simple flags
  return "boolean";
}

/**
 * Maps PostHog variations to LaunchDarkly variations
 * PostHog multivariate flags have variants array, simple flags are boolean
 */
function mapPostHogVariationsToLD(flag: PostHogFlag): (boolean | string | number | any)[] {
  // Check for multivariate variants (can be in variants array or filters.multivariate.variants)
  const variants = flag.variants || flag.filters?.multivariate?.variants || [];
  
  if (variants.length > 0) {
    const variations = variants.map(variant => {
      // Use the variant value if available, otherwise use the key
      let value = variant.value !== undefined ? variant.value : variant.key;
      
      // Parse string numbers to actual numbers if they look like numbers
      if (typeof value === "string" && /^-?\d+$/.test(value)) {
        const numValue = Number(value);
        if (!isNaN(numValue)) {
          value = numValue;
        }
      }
      
      return value;
    });
    
    // LaunchDarkly requires at least 2 variations for non-boolean flags
    if (variations.length === 1) {
      // Add a default/off variation
      const firstType = typeof variations[0];
      if (firstType === "string") {
        variations.push("");
      } else if (firstType === "number") {
        variations.push(0);
      } else if (firstType === "boolean") {
        variations.push(false);
      } else {
        variations.push(null);
      }
    }
    
    return variations;
  }
  
  // Check for remote config payload (single payload flag)
  if (flag.filters?.payloads && Object.keys(flag.filters.payloads).length > 0) {
    const payloadValues = Object.values(flag.filters.payloads).map(payload => {
      // Parse JSON strings if needed
      if (typeof payload === "string") {
        // Try to parse as JSON if it looks like JSON
        if ((payload.startsWith('"') && payload.endsWith('"')) || 
            payload.startsWith('{') || payload.startsWith('[')) {
          try {
            return JSON.parse(payload);
          } catch {
            // If parsing fails, return as-is
            return payload;
          }
        }
      }
      return payload;
    });
    
    // LaunchDarkly requires at least 2 variations for non-boolean flags
    if (payloadValues.length === 1) {
      const firstType = typeof payloadValues[0];
      if (firstType === "string") {
        payloadValues.push("");
      } else if (firstType === "number") {
        payloadValues.push(0);
      } else if (firstType === "boolean") {
        payloadValues.push(false);
      } else {
        payloadValues.push(null);
      }
    }
    
    return payloadValues;
  }
  
  // For simple boolean flags, return [true, false]
  return [true, false];
}

/**
 * Maps PostHog default on variation
 * For boolean flags: true
 * For multivariate: first variation (or first variant value)
 */
function mapPostHogDefaultOn(
  flag: PostHogFlag,
  variations: (boolean | string | number | any)[]
): boolean | string | number | any {
  if (variations.length === 0) {
    return true; // Fallback
  }
  
  // For boolean flags, return true
  if (variations.length === 2 && variations[0] === true && variations[1] === false) {
    return true;
  }
  
  // For multivariate flags, return the first variation
  return variations[0];
}

/**
 * Maps PostHog default off variation
 * For boolean flags: false
 * For multivariate: last variation (or last variant value)
 */
function mapPostHogDefaultOff(
  flag: PostHogFlag,
  variations: (boolean | string | number | any)[]
): boolean | string | number | any {
  if (variations.length === 0) {
    return false; // Fallback
  }
  
  // For boolean flags, return false
  if (variations.length === 2 && variations[0] === true && variations[1] === false) {
    return false;
  }
  
  // For multivariate flags, return the last variation
  return variations[variations.length - 1];
}

/**
 * Transforms PostHog rollout_percentage to LaunchDarkly fallthrough rollout
 */
function transformRolloutToFallthrough(
  rolloutPercentage: number | undefined,
  variationCount: number
): { variation?: number; rollout?: { variations: Array<{ variation: number; weight: number }> } } {
  if (!rolloutPercentage && rolloutPercentage !== 0) {
    // No rollout specified, use default variation
    return { variation: 0 };
  }
  
  if (rolloutPercentage === 0) {
    return { variation: variationCount - 1 }; // Off variation
  }
  
  if (rolloutPercentage === 100) {
    return { variation: 0 }; // On variation
  }
  
  // Percentage rollout - split between first variation and off variation
  const onWeight = Math.round(rolloutPercentage * 100);
  const offWeight = 10000 - onWeight;
  
  return {
    rollout: {
      variations: [
        { variation: 0, weight: onWeight },
        { variation: variationCount - 1, weight: offWeight }
      ]
    }
  };
}

/**
 * Transforms PostHog property filter operator to LaunchDarkly operator
 */
function mapPostHogOperatorToLD(operator?: string): string {
  if (!operator) return "in";
  
  const operatorMap: Record<string, string> = {
    "equals": "in",
    "not_equals": "notIn",
    "contains": "contains",
    "not_contains": "notContains",
    "regex": "matches",
    "gt": "greaterThan",
    "gte": "greaterThanOrEqual",
    "lt": "lessThan",
    "lte": "lessThanOrEqual",
    "in": "in",
    "not_in": "notIn"
  };
  
  return operatorMap[operator.toLowerCase()] || "in";
}

/**
 * Transforms PostHog filters to LaunchDarkly rules
 */
function transformFiltersToRules(
  filters: PostHogFilters | undefined,
  defaultVariation: number,
  variations: (boolean | string | number | any)[],
  variantKeyToIndex?: Map<string, number>
): Array<{
  variation?: number;
  rollout?: { variations: Array<{ variation: number; weight: number }> };
  clauses: Array<{
    attribute: string;
    op: string;
    values: any[];
    negate?: boolean;
  }>;
  trackEvents?: boolean;
}> {
  if (!filters || !filters.groups || filters.groups.length === 0) {
    return [];
  }
  
  const rules: Array<{
    variation?: number;
    rollout?: { variations: Array<{ variation: number; weight: number }> };
    clauses: Array<{
      attribute: string;
      op: string;
      values: any[];
      negate?: boolean;
    }>;
    trackEvents?: boolean;
  }> = [];
  
  for (const group of filters.groups) {
    if (!group.properties || group.properties.length === 0) {
      continue;
    }
    
    const clauses = group.properties.map(prop => ({
      attribute: prop.key,
      op: mapPostHogOperatorToLD(prop.operator),
      values: Array.isArray(prop.value) ? prop.value : [prop.value],
      negate: false
    }));
    
    // Determine variation - if group has variant, map it to variation index
    let targetVariation = defaultVariation;
    if (group.variant !== undefined && variantKeyToIndex) {
      const mappedIndex = variantKeyToIndex.get(group.variant);
      if (mappedIndex !== undefined) {
        targetVariation = mappedIndex;
      }
    }
    
    // Handle rollout percentage on the group
    const groupRollout = group.rollout_percentage;
    
    if (groupRollout !== undefined && groupRollout !== null && groupRollout !== 100) {
      // If rollout is not 100%, create a rollout distribution
      if (groupRollout === 0) {
        // 0% rollout means off variation
        rules.push({
          variation: variations.length - 1,
          clauses,
          trackEvents: true
        });
      } else {
        // Partial rollout - split between target variation and off variation
        const onWeight = Math.round(groupRollout * 100);
        const offWeight = 10000 - onWeight;
        
        rules.push({
          rollout: {
            variations: [
              { variation: targetVariation, weight: onWeight },
              { variation: variations.length - 1, weight: offWeight }
            ]
          },
          clauses,
          trackEvents: true
        });
      }
    } else {
      // 100% rollout or no rollout specified - use variation directly
      rules.push({
        variation: targetVariation,
        clauses,
        trackEvents: true
      });
    }
  }
  
  return rules;
}

/**
 * Creates environment configuration from PostHog flag
 */
function createEnvironmentConfig(
  flag: PostHogFlag,
  variations: (boolean | string | number | any)[]
): EnvironmentConfig {
  const defaultOnVariation = mapPostHogDefaultOn(flag, variations);
  const defaultOffVariation = mapPostHogDefaultOff(flag, variations);
  const onVariationIndex = variations.findIndex(v => v === defaultOnVariation);
  const offVariationIndex = variations.findIndex(v => v === defaultOffVariation);
  
  // Create variant key to index mapping for multivariate flags
  const variantKeyToIndex = new Map<string, number>();
  const variants = flag.variants || flag.filters?.multivariate?.variants || [];
  if (variants.length > 0) {
    variants.forEach((variant, index) => {
      variantKeyToIndex.set(variant.key, index);
    });
  }
  
  const fallthrough = transformRolloutToFallthrough(flag.rollout_percentage, variations.length);
  const rules = transformFiltersToRules(
    flag.filters, 
    onVariationIndex >= 0 ? onVariationIndex : 0,
    variations,
    variantKeyToIndex.size > 0 ? variantKeyToIndex : undefined
  );
  
  return {
    on: flag.active ?? false,
    archived: flag.deleted ?? false,
    fallthrough,
    rules: rules.length > 0 ? rules : undefined,
    offVariation: offVariationIndex >= 0 ? offVariationIndex : variations.length - 1
  };
}

/**
 * Exports flags for a single environment
 */
async function exportForEnvironment(
  env: string,
  apiKey: string,
  projectId: string | undefined,
  region: PostHogRegion,
  prefixType: PrefixType,
  stripPrefix: boolean,
  projectIdentifier: string
): Promise<number> {
  const prefix = `${env}-`;
  let flags: PostHogFlag[] = [];

  if (prefixType === "project") {
    // Find projects with this environment prefix
    console.log(`\n📋 Environment: ${env.toUpperCase()}`);
    
    let matchingProjects: Array<{ id: string; name: string }> = [];
    
    if (projectId) {
      // If project ID/name is specified, find that specific project
      // Supports both numeric ID and project name
      console.log(`   Targeting specific project: ${projectId}...`);
      const projects = await fetchPostHogProjects(apiKey, region);
      const targetProject = projects.find(p => 
        p.id === projectId || p.name.toLowerCase() === projectId.toLowerCase()
      );
      
      if (!targetProject) {
        throw new Error(
          `Project "${projectId}" not found or not accessible. ` +
          `Available projects: ${projects.map(p => `${p.name} (${p.id})`).join(", ")}`
        );
      }
      
      if (!targetProject.name.toLowerCase().startsWith(prefix.toLowerCase())) {
        console.log(Colors.yellow(`   ⚠️  Warning: Project "${targetProject.name}" doesn't start with prefix '${prefix}'`));
        console.log(Colors.yellow(`   Continuing anyway since project was explicitly specified...`));
      }
      
      matchingProjects = [targetProject];
      console.log(`   ✅ Using project: ${targetProject.name} (ID: ${targetProject.id})`);
    } else {
      // Auto-discover projects with matching prefix
      console.log(`   Looking for projects with prefix '${prefix}'...`);
      const projects = await fetchPostHogProjects(apiKey, region);
      matchingProjects = projects.filter(p => 
        p.name.toLowerCase().startsWith(prefix.toLowerCase())
      );
      
      if (matchingProjects.length === 0) {
        console.log(Colors.yellow(`   ⚠️  No projects found with prefix '${prefix}'`));
        return 0;
      }
      
      console.log(`   ✅ Found ${matchingProjects.length} matching project(s):`);
      matchingProjects.forEach(p => {
        console.log(`      - ${p.name} (ID: ${p.id})`);
      });
    }
    
    // Fetch flags from each matching project
    for (const proj of matchingProjects) {
      console.log(`   📥 Fetching flags from project ${proj.name} (ID: ${proj.id})...`);
      const projectFlags = await fetchPostHogFlags(apiKey, proj.id, region);
      flags.push(...projectFlags);
      console.log(`      Found ${projectFlags.length} flags`);
    }
  } else {
    // Filter flags by prefix within a project
    console.log(`\n📋 Environment: ${env.toUpperCase()}`);
    console.log(`   Fetching flags with prefix '${prefix}'...`);
    
    if (!projectId) {
      throw new Error(`Project key or name required when using flag prefix mode. Use -p or --projKey.`);
    }
    
    // Resolve project ID if name was provided
    let resolvedProjectId = projectId;
    const projects = await fetchPostHogProjects(apiKey, region);
    const targetProject = projects.find(p => 
      p.id === projectId || p.name.toLowerCase() === projectId.toLowerCase()
    );
    
    if (!targetProject) {
      throw new Error(
        `Project "${projectId}" not found or not accessible. ` +
        `Available projects: ${projects.map(p => `${p.name} (${p.id})`).join(", ")}`
      );
    }
    
    resolvedProjectId = targetProject.id;
    console.log(`   ✅ Using project: ${targetProject.name} (ID: ${resolvedProjectId})`);
    
    const allFlags = await fetchPostHogFlags(apiKey, resolvedProjectId, region);
    flags = allFlags.filter(flag => 
      flag.key.toLowerCase().startsWith(prefix.toLowerCase())
    );
    console.log(`   ✅ Found ${flags.length} flags with prefix '${prefix}'`);
  }

  if (flags.length === 0) {
    console.log(`   ⚠️  No flags to export for ${env}`);
    return 0;
  }

  // Transform to LaunchDarkly format
  console.log(`   🔄 Transforming ${flags.length} flags to LaunchDarkly format...`);
  const ldFlags = flags.map(flag => 
    transformPostHogToLD(flag, prefix, stripPrefix)
  );
  
  if (stripPrefix) {
    console.log(`   ✂️  Stripped prefix '${prefix}' from flag keys`);
  }

  // Create output directory structure (consistent with import script expectations)
  const importFilesDir = `./data/third-party-migrations/import-files/`;
  ensureDirSync(importFilesDir);
  const finalOutputPath = `${importFilesDir}flags-${projectIdentifier}.json`;
  
  const cwd = Deno.cwd();
  const fullPath = `${cwd}/${finalOutputPath}`;
  console.log(`   💾 Saving to ${finalOutputPath}...`);
  await Deno.writeTextFile(
    finalOutputPath,
    JSON.stringify(ldFlags, null, 2)
  );
  console.log(`   ✅ Exported ${ldFlags.length} flags to ${finalOutputPath}`);
  console.log(`   📁 Full path: ${fullPath}`);

  return ldFlags.length;
}

/**
 * Gets flags and environment config for a specific environment
 * Returns both flag definitions and environment-specific configuration
 */
async function getFlagsWithEnvironmentConfig(
  env: string,
  apiKey: string,
  projectId: string | undefined,
  region: PostHogRegion,
  prefixType: PrefixType,
  flagPrefix?: string,
  stripPrefix?: boolean,
  useEnvironmentPrefix?: boolean
): Promise<{ flags: PostHogFlag[]; flagPrefix: string }> {
  const prefix = `${env}-`;
  let flags: PostHogFlag[] = [];

  if (prefixType === "project") {
    let matchingProjects: Array<{ id: string; name: string }> = [];
    
    // When using --environments, ignore projectId and search by environment prefix
    if (useEnvironmentPrefix) {
      const projects = await fetchPostHogProjects(apiKey, region);
      matchingProjects = projects.filter(p => 
        p.name.toLowerCase().startsWith(prefix.toLowerCase())
      );
      
      if (matchingProjects.length === 0) {
        console.log(`   ⚠️  No project found matching prefix '${prefix}'`);
        return { flags: [], flagPrefix: prefix };
      }
    } else if (projectId) {
      const projects = await fetchPostHogProjects(apiKey, region);
      const targetProject = projects.find(p => 
        p.id === projectId || p.name.toLowerCase() === projectId.toLowerCase()
      );
      
      if (!targetProject) {
        throw new Error(
          `Project "${projectId}" not found or not accessible. ` +
          `Available projects: ${projects.map(p => `${p.name} (${p.id})`).join(", ")}`
        );
      }
      
      matchingProjects = [targetProject];
    } else {
      const projects = await fetchPostHogProjects(apiKey, region);
      matchingProjects = projects.filter(p => 
        p.name.toLowerCase().startsWith(prefix.toLowerCase())
      );
    }
    
    for (const proj of matchingProjects) {
      const projectFlags = await fetchPostHogFlags(apiKey, proj.id, region);
      flags.push(...projectFlags);
    }
  } else {
    if (!projectId) {
      throw new Error(`Project key or name required when using flag prefix mode.`);
    }
    
    const projects = await fetchPostHogProjects(apiKey, region);
    const targetProject = projects.find(p => 
      p.id === projectId || p.name.toLowerCase() === projectId.toLowerCase()
    );
    
    if (!targetProject) {
      throw new Error(`Project "${projectId}" not found or not accessible.`);
    }
    
    const allFlags = await fetchPostHogFlags(apiKey, targetProject.id, region);
    flags = allFlags.filter(flag => 
      flag.key.toLowerCase().startsWith(prefix.toLowerCase())
    );
  }

  return { flags, flagPrefix: prefix };
}

/**
 * Merges environment configurations into flag definitions
 */
function mergeEnvironmentData(
  primaryFlags: ImportFlag[],
  environmentFlags: Map<string, PostHogFlag[]>,
  flagPrefix?: string,
  stripPrefix?: boolean
): FlagWithEnvironments[] {
  const flagsMap = new Map<string, FlagWithEnvironments>();
  
  // Initialize flags from primary environment
  for (const flag of primaryFlags) {
    flagsMap.set(flag.key, {
      ...flag,
      environments: {}
    });
  }
  
  // Add environment-specific configs
  for (const [env, flags] of environmentFlags.entries()) {
    for (const postHogFlag of flags) {
      const originalKey = postHogFlag.key || postHogFlag.id?.toString() || "";
      // Use the environment-specific prefix for matching (e.g., "dev-", "uat-")
      const envPrefix = `${env}-`;
      // When using flag prefix mode, we need to strip the env prefix to match the base key
      const processedKey = processFlagKey(originalKey, envPrefix, stripPrefix);
      
      const flag = flagsMap.get(processedKey);
      if (!flag) {
        // Flag not in primary, skip (or could add it)
        continue;
      }
      
      const variations = mapPostHogVariationsToLD(postHogFlag);
      const envConfig = createEnvironmentConfig(postHogFlag, variations);
      
      flag.environments![env] = envConfig;
    }
  }
  
  return Array.from(flagsMap.values());
}

async function main() {
  try {
    console.log(Colors.blue("📤 PostHog Flag Export Tool"));
    console.log("=====================================\n");

    // Get API key from utility function
    const apiKey = await getPostHogApiKey();
    const region = inputArgs.region;
    const baseUrl = getPostHogBaseUrl(region);
    
    // Validate arguments
    if (inputArgs.environments && !inputArgs.prefixType) {
      throw new Error("--prefix-type is required when using --environments. Use 'flag' or 'project'.");
    }
    
    if (inputArgs.prefixType && !inputArgs.environments) {
      throw new Error("--environments is required when using --prefix-type.");
    }
    
    if (inputArgs.projectPrefix && inputArgs.projKey) {
      throw new Error("Cannot specify both --projKey and --project-prefix. Use one or the other.");
    }
    
    if (inputArgs.environments && (inputArgs.projectPrefix || inputArgs.flagPrefix)) {
      throw new Error("Cannot use --environments with --project-prefix or --flag-prefix. Use --environments with --prefix-type instead.");
    }

    if (inputArgs.dryRun) {
      console.log(Colors.yellow("🔍 DRY RUN MODE - No data will be exported\n"));
      console.log("Would fetch flags from PostHog with:");
      console.log(`  API Key: ${apiKey.substring(0, 10)}...`);
      console.log(`  Region: ${region} (${baseUrl})`);
      
      if (inputArgs.environments) {
        const envs = inputArgs.environments.split(",").map(e => e.trim());
        const primaryEnv = inputArgs.primaryEnvironment || envs[0];
        const projectIdentifier = await getProjectIdentifier(
          apiKey,
          region,
          inputArgs.projKey,
          primaryEnv,
          inputArgs.prefixType
        );
        console.log(`  Environments: ${envs.join(", ")}`);
        console.log(`  Primary Environment: ${primaryEnv} (for flag definitions)`);
        console.log(`  Prefix Type: ${inputArgs.prefixType}`);
        console.log(`  Strip Prefix: ${inputArgs.stripPrefix ? "enabled" : "disabled"}`);
        console.log(`  Skip Environments: ${inputArgs.skipEnvironments ? "yes (flags only)" : "no (with environment data)"}`);
        if (inputArgs.projKey) {
          console.log(`  Project Key: ${inputArgs.projKey} (targeting specific project)`);
        } else if (inputArgs.prefixType === "project") {
          console.log(`  Project Key: (auto-discover projects with prefix)`);
        } else if (inputArgs.prefixType === "flag") {
          console.log(`  Project Key: (required for flag prefix mode)`);
        }
        console.log(`  Output: ./data/third-party-migrations/import-files/flags-${projectIdentifier}.json`);
      } else {
        const projectIdentifier = await getProjectIdentifier(
          apiKey,
          region,
          inputArgs.projKey,
          undefined,
          undefined
        );
      if (inputArgs.projKey) {
        console.log(`  Project Key: ${inputArgs.projKey}`);
        }
        if (inputArgs.projectPrefix) {
          console.log(`  Project Prefix: ${inputArgs.projectPrefix}`);
        }
        if (inputArgs.flagPrefix) {
          console.log(`  Flag Prefix Filter: ${inputArgs.flagPrefix}`);
        }
        if (inputArgs.stripPrefix) {
          console.log(`  Strip Prefix: enabled`);
        }
        console.log(`  Output: ./data/third-party-migrations/import-files/flags-${projectIdentifier}.json`);
      }
      return;
    }

    // Handle environment-based export
    if (inputArgs.environments && inputArgs.prefixType) {
      const environments = inputArgs.environments.split(",").map(e => e.trim()).filter(e => e.length > 0);
      
      if (environments.length === 0) {
        throw new Error("No valid environments specified. Provide comma-separated list like 'prod,dev,uat'");
      }

      // Determine primary environment
      const primaryEnv = inputArgs.primaryEnvironment || environments[0];
      if (!environments.includes(primaryEnv)) {
        throw new Error(`Primary environment "${primaryEnv}" not found in environments list: ${environments.join(", ")}`);
      }

      // When using flag prefix mode with environments, automatically strip prefixes
      // so that prod-test1, dev-test1, uat-test1 all become "test1"
      const shouldStripPrefix = Boolean(inputArgs.stripPrefix) || 
        (inputArgs.prefixType === "flag" && Boolean(inputArgs.environments));
      
      console.log(`🌍 Exporting flags for ${environments.length} environment(s): ${environments.join(", ")}`);
      console.log(`   Primary environment: ${primaryEnv} (for flag definitions)`);
      console.log(`   Prefix type: ${inputArgs.prefixType}`);
      console.log(`   Strip prefix: ${shouldStripPrefix ? "yes" : "no"}${shouldStripPrefix && !inputArgs.stripPrefix ? " (auto-enabled for flag prefix mode)" : ""}`);
      console.log(`   Include environments: ${inputArgs.skipEnvironments ? "no" : "yes"}\n`);

      // Get flags from primary environment for base definitions
      console.log(`📋 Step 1: Getting flag definitions from primary environment '${primaryEnv}'...`);
      const primaryPrefix = `${primaryEnv}-`;
      const { flags: primaryFlagsData } = await getFlagsWithEnvironmentConfig(
        primaryEnv,
        apiKey,
        inputArgs.projKey,
        region,
        inputArgs.prefixType,
        primaryPrefix,
        shouldStripPrefix,
        true // useEnvironmentPrefix = true when using --environments
      );
      
      if (primaryFlagsData.length === 0) {
        throw new Error(`No flags found in primary environment '${primaryEnv}'`);
      }
      
      console.log(`   ✅ Found ${primaryFlagsData.length} flags in primary environment\n`);
      
      // Transform primary flags to base ImportFlag format
      const primaryFlags = primaryFlagsData.map(flag => 
        transformPostHogToLD(flag, primaryPrefix, shouldStripPrefix)
      );

      // Determine project identifier and create output directory (consistent with import script expectations)
      const projectIdentifier = await getProjectIdentifier(
        apiKey,
        region,
        inputArgs.projKey,
        primaryEnv,
        inputArgs.prefixType
      );
      const importFilesDir = `./data/third-party-migrations/import-files/`;
      ensureDirSync(importFilesDir);
      const outputPath = `${importFilesDir}flags-${projectIdentifier}.json`;
      const cwd = Deno.cwd();
      const fullPath = `${cwd}/${outputPath}`;
      
      if (inputArgs.skipEnvironments) {
        // Simple export: just flags, no environment data
        console.log(`📋 Step 2: Exporting flags without environment data...`);
        
        await Deno.writeTextFile(outputPath, JSON.stringify(primaryFlags, null, 2));
        console.log(`✅ Exported ${primaryFlags.length} flags to ${outputPath}`);
        console.log(`📁 Full path: ${fullPath}`);
      } else {
        // Full export: flags with environment data
        console.log(`📋 Step 2: Collecting environment-specific configurations...`);
        const environmentFlagsMap = new Map<string, PostHogFlag[]>();
        
        for (const env of environments) {
          console.log(`   📥 Fetching flags for environment '${env}'...`);
          const { flags: envFlags } = await getFlagsWithEnvironmentConfig(
            env,
            apiKey,
            inputArgs.projKey,
            region,
            inputArgs.prefixType,
            `${env}-`,
            shouldStripPrefix,
            true // useEnvironmentPrefix = true when using --environments
          );
          environmentFlagsMap.set(env, envFlags);
          console.log(`      Found ${envFlags.length} flags`);
        }
        
        console.log(`\n📋 Step 3: Merging environment data into flag definitions...`);
        const flagsWithEnvironments = mergeEnvironmentData(
          primaryFlags,
          environmentFlagsMap,
          primaryPrefix,
          shouldStripPrefix
        );
        
        // Export merged flags
        console.log(`💾 Saving to ${outputPath}...`);
        await Deno.writeTextFile(outputPath, JSON.stringify(flagsWithEnvironments, null, 2));
        console.log(`✅ Exported ${flagsWithEnvironments.length} flags with environment data to ${outputPath}`);
        console.log(`📁 Full path: ${fullPath}`);
        
        // Summary
        console.log(`\n${Colors.green("=".repeat(50))}`);
        console.log(Colors.green("📊 Export Summary"));
        console.log(Colors.green("=".repeat(50)));
        console.log(`  Primary environment: ${primaryEnv}`);
        console.log(`  Total flags: ${flagsWithEnvironments.length}`);
        console.log(`  Environments included: ${environments.join(", ")}`);
        console.log(`\n📋 Next step: Import flags using:`);
        console.log(`   deno task import-flags -f flags-${projectIdentifier}.json -p YOUR_PROJECT_KEY`);
      }
      
      return;
    }

    // Legacy single-export mode
    let allFlags: PostHogFlag[] = [];
    const projectIds: string[] = [];

    // Handle project prefix mode
    if (inputArgs.projectPrefix) {
      console.log(`📋 Fetching projects with prefix '${inputArgs.projectPrefix}'...`);
      const projects = await fetchPostHogProjects(apiKey, region);
      const matchingProjects = projects.filter(p => 
        p.name.toLowerCase().startsWith(inputArgs.projectPrefix!.toLowerCase())
      );
      
      if (matchingProjects.length === 0) {
        throw new Error(`No projects found with prefix '${inputArgs.projectPrefix}'`);
      }
      
      console.log(`✅ Found ${matchingProjects.length} matching project(s):`);
      matchingProjects.forEach(p => {
        console.log(`   - ${p.name} (ID: ${p.id})`);
        projectIds.push(p.id);
      });
      console.log();
      
      // Fetch flags from each matching project
      for (const projectId of projectIds) {
        console.log(`📥 Fetching flags from project ${projectId}...`);
        const flags = await fetchPostHogFlags(apiKey, projectId, region);
        allFlags.push(...flags);
        console.log(`   Found ${flags.length} flags\n`);
      }
    } else {
      // Single project mode
      console.log(`📥 Fetching flags from PostHog (${region} region)...`);
      allFlags = await fetchPostHogFlags(apiKey, inputArgs.projKey, region);
    }

    // Filter by flag prefix if specified
    if (inputArgs.flagPrefix) {
      const beforeCount = allFlags.length;
      allFlags = allFlags.filter(flag => 
        flag.key.toLowerCase().startsWith(inputArgs.flagPrefix!.toLowerCase())
      );
      console.log(`🔍 Filtered flags by prefix '${inputArgs.flagPrefix}': ${beforeCount} → ${allFlags.length} flags\n`);
    }

    console.log(`✅ Total flags to export: ${allFlags.length}\n`);

    // Transform to LaunchDarkly format
    console.log("🔄 Transforming flags to LaunchDarkly format...");
    const ldFlags = allFlags.map(flag => 
      transformPostHogToLD(flag, inputArgs.flagPrefix, inputArgs.stripPrefix)
    );
    
    if (inputArgs.stripPrefix && inputArgs.flagPrefix) {
      console.log(`   Stripped prefix '${inputArgs.flagPrefix}' from flag keys`);
    }
    
    console.log(`✅ Transformed ${ldFlags.length} flags\n`);

    // Determine project identifier and create output directory (consistent with import script expectations)
        const projectIdentifier = await getProjectIdentifier(
          apiKey,
          region,
          inputArgs.projKey,
          undefined,
          undefined
        );
    const importFilesDir = `./data/third-party-migrations/import-files/`;
    ensureDirSync(importFilesDir);
    const outputPath = `${importFilesDir}flags-${projectIdentifier}.json`;
    
    const cwd = Deno.cwd();
    const fullPath = `${cwd}/${outputPath}`;
    console.log(`💾 Saving to ${outputPath}...`);
    await Deno.writeTextFile(
      outputPath,
      JSON.stringify(ldFlags, null, 2)
    );
    console.log(`✅ Exported ${ldFlags.length} flags to ${outputPath}`);
    console.log(`📁 Full path: ${fullPath}`);

    console.log(`\n📋 Next step: Import flags using:`);
    console.log(`   deno task import-flags -f flags-${projectIdentifier}.json -p YOUR_PROJECT_KEY`);

  } catch (error) {
    console.error(Colors.red("❌ Fatal error:"), error instanceof Error ? error.message : String(error));
    Deno.exit(1);
  }
}

if (import.meta.main) {
  main();
}

