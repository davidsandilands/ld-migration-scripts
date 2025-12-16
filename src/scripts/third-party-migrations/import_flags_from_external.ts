import yargs from "https://deno.land/x/yargs@v17.7.2-deno/deno.ts";
import * as Colors from "https://deno.land/std@0.149.0/fmt/colors.ts";
import { getDestinationApiKey } from "../../utils/api_keys.ts";
import {
  parseFlagImportFile,
  validateFlagData,
  convertToLaunchDarklyFlag,
  createFlagViaAPI,
  generateImportReport,
  ldAPIRequest,
  ldAPIPatchRequest,
  rateLimitRequest,
  buildPatch,
  buildRules,
  type Rule,
} from "../../utils/utils.ts";
import type { ImportFlag, ImportResult } from "../../types/deno.d.ts";

interface Arguments {
  file: string;
  project: string;
  dryRun: boolean;
  output?: string;
  domain?: string;
}

const inputArgs: Arguments = yargs(Deno.args)
  .alias("f", "file")
  .alias("p", "project")
  .alias("d", "dry-run")
  .alias("o", "output")
  .alias("domain", "domain")
  .boolean("d")
  .demandOption(["f", "p"])
  .describe("domain", "LaunchDarkly domain (default: app.launchdarkly.com)")
  .parse() as Arguments;

/**
 * Gets existing environments from the target LaunchDarkly project
 */
async function getExistingEnvironments(apiKey: string, domain: string, projectKey: string): Promise<string[]> {
  const req = ldAPIRequest(apiKey, domain, `projects/${projectKey}/environments`);
  const response = await rateLimitRequest(req, 'environments');
  if (response.status === 200) {
    const data = await response.json();
    return data.items.map((env: any) => env.key);
  }
  return [];
}

/**
 * Builds patch operations for an environment configuration
 * Works with the same structure as LD-to-LD migration script
 */
function buildEnvironmentPatches(envKey: string, envConfig: any): any[] {
  const patches: any[] = [];
  
  // Filter out internal fields like the LD-to-LD script does
  const parsedData: Record<string, any> = Object.keys(envConfig)
    .filter((key) => !key.includes("salt"))
    .filter((key) => !key.includes("version"))
    .filter((key) => !key.includes("lastModified"))
    .filter((key) => !key.includes("_environmentName"))
    .filter((key) => !key.includes("_site"))
    .filter((key) => !key.includes("_summary"))
    .filter((key) => !key.includes("sel"))
    .filter((key) => !key.includes("access"))
    .filter((key) => !key.includes("_debugEventsUntilDate"))
    .filter((key) => !key.startsWith("_"))
    .filter((key) => !key.startsWith("-"))
    .reduce((cur, key) => {
      return Object.assign(cur, { [key]: envConfig[key] });
    }, {});
  
  // Build patches for each field
  Object.keys(parsedData).forEach((key) => {
    if (key === "rules") {
      // Handle rules specially - convert to LaunchDarkly Rule format
      const rules = parsedData[key];
      if (Array.isArray(rules)) {
        const ldRules: Rule[] = rules.map((rule: any, index: number) => {
          const ldRule: any = {
            _id: `rule-${index}`,
            _generation: 0,
            _deleted: false,
            clauses: (rule.clauses || []).map((clause: any, clauseIndex: number) => ({
              _id: `clause-${index}-${clauseIndex}`,
              attribute: clause.attribute,
              op: clause.op,
              values: clause.values,
              negate: clause.negate || false,
            })),
            trackEvents: rule.trackEvents || false,
          };
          
          // Add variation or rollout (but not both)
          if (rule.variation !== undefined) {
            ldRule.variation = rule.variation;
          } else if (rule.rollout) {
            ldRule.rollout = rule.rollout;
          }
          
          return ldRule as Rule;
        });
        patches.push(...buildRules(ldRules, `environments/${envKey}`));
      }
    } else {
      patches.push(
        buildPatch(
          `environments/${envKey}/${key}`,
          "replace",
          parsedData[key]
        )
      );
    }
  });
  
  return patches;
}

/**
 * Applies environment configuration to a flag
 */
async function applyEnvironmentConfig(
  apiKey: string,
  domain: string,
  projectKey: string,
  flagKey: string,
  envKey: string,
  envConfig: any,
  dryRun: boolean,
  retryCount: number = 0
): Promise<boolean> {
  const patches = buildEnvironmentPatches(envKey, envConfig);
  
  if (patches.length === 0) {
    return true;
  }
  
  if (dryRun) {
    console.log(Colors.gray(`      [DRY RUN] Would apply ${patches.length} patch(es) for environment ${envKey}`));
    return true;
  }
  
  try {
    const patchReq = ldAPIPatchRequest(
      apiKey,
      domain,
      `flags/${projectKey}/${flagKey}`,
      patches
    );
    
    const response = await rateLimitRequest(patchReq, 'flags');
    
    if (response.status === 200 || response.status === 201) {
      return true;
    } else if (response.status === 404 && retryCount < 2) {
      // Environment might not be ready yet, retry after delay
      console.log(Colors.yellow(`      ⏳ ${envKey}: Environment not ready, retrying in 3s... (attempt ${retryCount + 1}/2)`));
      await new Promise(resolve => setTimeout(resolve, 3000));
      return await applyEnvironmentConfig(apiKey, domain, projectKey, flagKey, envKey, envConfig, dryRun, retryCount + 1);
    } else {
      const errorText = await response.text().catch(() => response.statusText);
      console.log(Colors.red(`      ❌ ${envKey}: Failed to apply config (HTTP ${response.status}): ${errorText}`));
      return false;
    }
  } catch (error) {
    console.log(Colors.red(`      ❌ ${envKey}: Error applying config: ${error instanceof Error ? error.message : String(error)}`));
    return false;
  }
}

async function main() {
  try {
    console.log(Colors.blue("🚀 LaunchDarkly Flag Import Tool"));
    console.log("=====================================\n");

    // Check if file exists in the import-files directory
    const importFilesDir = "./data/third-party-migrations/import-files/";
    const filePath = inputArgs.file.startsWith("/") || inputArgs.file.startsWith("./") 
      ? inputArgs.file 
      : `${importFilesDir}${inputArgs.file}`;
    
    try {
      await Deno.stat(filePath);
    } catch {
      console.error(Colors.red(`❌ File not found: ${filePath}`));
      console.error(Colors.yellow(`💡 Place your import files in: ${importFilesDir}`));
      console.error(Colors.yellow(`   Or provide the full path to your file`));
      Deno.exit(1);
    }

    // Parse input file
    console.log(`📁 Parsing file: ${filePath}`);
    const flags = await parseFlagImportFile(filePath);
    console.log(`✅ Found ${flags.length} flags to import\n`);

    // Validate flag data
    console.log("🔍 Validating flag data...");
    const validation = validateFlagData(flags);
    
    if (!validation.valid) {
      console.error(Colors.red("❌ Validation failed:"));
      validation.errors.forEach(error => console.error(Colors.red(`   ${error}`)));
      Deno.exit(1);
    }
    console.log("✅ All flags validated successfully\n");

    if (inputArgs.dryRun) {
      console.log(Colors.yellow("🔍 DRY RUN MODE - No flags will be created\n"));
      console.log("📋 Flags that would be created:");
      
      for (const flag of flags) {
        const ldFlag = convertToLaunchDarklyFlag(flag);
        console.log(`\n   ${Colors.cyan(flag.key)}:`);
        console.log(`     Name: ${flag.name || 'N/A'}`);
        console.log(`     Kind: ${flag.kind}`);
        console.log(`     Variations: ${JSON.stringify(ldFlag.variations.map(v => v.value))}`);
        console.log(`     Defaults: on=${ldFlag.defaults.onVariation}, off=${ldFlag.defaults.offVariation}`);
        if (flag.tags && flag.tags.length > 0) {
          console.log(`     Tags: ${flag.tags.join(', ')}`);
        }
        
        // Show environment-specific configurations if present
        if ('environments' in flag && flag.environments && typeof flag.environments === 'object') {
          const envs = flag.environments as Record<string, any>;
          const envKeys = Object.keys(envs);
          if (envKeys.length > 0) {
            console.log(`     Environments:`);
            for (const envKey of envKeys) {
              const envConfig = envs[envKey];
              console.log(`       ${envKey}:`);
              console.log(`         On: ${envConfig.on ? 'true' : 'false'}`);
              
              // Show fallthrough
              if (envConfig.fallthrough) {
                if (envConfig.fallthrough.variation !== undefined) {
                  console.log(`         Fallthrough: variation ${envConfig.fallthrough.variation}`);
                } else if (envConfig.fallthrough.rollout) {
                  const rollout = envConfig.fallthrough.rollout;
                  const totalWeight = rollout.variations.reduce((sum: number, v: any) => sum + v.weight, 0);
                  const percentages = rollout.variations.map((v: any) => {
                    const pct = Math.round((v.weight / totalWeight) * 100);
                    return `variation ${v.variation}: ${pct}%`;
                  });
                  console.log(`         Fallthrough: ${percentages.join(', ')}`);
                }
              }
              
              // Show rules
              if (envConfig.rules && envConfig.rules.length > 0) {
                console.log(`         Rules: ${envConfig.rules.length}`);
                envConfig.rules.forEach((rule: any, idx: number) => {
                  const clauseDesc = rule.clauses.map((c: any) => 
                    `${c.attribute} ${c.op} ${JSON.stringify(c.values)}`
                  ).join(' AND ');
                  
                  if (rule.variation !== undefined) {
                    console.log(`           Rule ${idx + 1}: ${clauseDesc} → variation ${rule.variation}`);
                  } else if (rule.rollout) {
                    const totalWeight = rule.rollout.variations.reduce((sum: number, v: any) => sum + v.weight, 0);
                    const percentages = rule.rollout.variations.map((v: any) => {
                      const pct = Math.round((v.weight / totalWeight) * 100);
                      return `variation ${v.variation}: ${pct}%`;
                    });
                    console.log(`           Rule ${idx + 1}: ${clauseDesc} → ${percentages.join(', ')}`);
                  }
                });
              }
            }
          }
        }
      }
      
      // Check for environment configurations in dry run
      let envConfigCount = 0;
      for (const flag of flags) {
        if (flag.environments && typeof flag.environments === 'object') {
          envConfigCount += Object.keys(flag.environments).length;
        }
      }
      
      if (envConfigCount > 0) {
        console.log(`\n🌍 Environment configurations: ${envConfigCount} environment(s) would be configured`);
      }
      
      console.log(`\n✅ Dry run completed. ${flags.length} flags would be created.`);
      return;
    }

    // Get destination API key from config
    const apiKey = await getDestinationApiKey();
    const domain = inputArgs.domain || "app.launchdarkly.com";
    
    // Get existing environments in target project
    console.log("🔍 Checking target project environments...");
    const existingEnvs = await getExistingEnvironments(apiKey, domain, inputArgs.project);
    console.log(`   Found environments: ${existingEnvs.length > 0 ? existingEnvs.join(', ') : 'none'}\n`);
    
    // Import flags
    console.log("🚀 Starting flag import...\n");
    const results: ImportResult[] = [];
    
    for (let i = 0; i < flags.length; i++) {
      const flag = flags[i];
      console.log(`[${i + 1}/${flags.length}] Processing flag: ${Colors.cyan(flag.key)}`);
      
      let flagCreated = false;
      let flagAlreadyExisted = false;
      let createdFlagKey = flag.key;
      
      // Check if flag already exists
      try {
        const checkFlagReq = ldAPIRequest(
          apiKey,
          domain,
          `flags/${inputArgs.project}/${flag.key}`
        );
        const checkFlagResp = await rateLimitRequest(checkFlagReq, 'flags');
        
        if (checkFlagResp.status === 200) {
          // Flag already exists - skip creation but still apply environment configs
          flagCreated = true;
          flagAlreadyExisted = true;
          console.log(Colors.gray(`   ⚠️  Flag already exists, will update environment configurations...`));
        } else if (checkFlagResp.status === 404) {
          // Flag doesn't exist, we'll create it
          flagAlreadyExisted = false;
        }
      } catch (error) {
        // If check fails, proceed with creation attempt
        console.log(Colors.gray(`   Could not check if flag exists, will attempt creation...`));
      }
      
      // Create flag if it doesn't exist
      if (!flagAlreadyExisted) {
        try {
          const ldFlag = convertToLaunchDarklyFlag(flag);
          const result = await createFlagViaAPI(apiKey, domain, inputArgs.project, ldFlag);
          results.push(result);
          
          if (result.success) {
            flagCreated = true;
            console.log(`   ✅ Created successfully (${result.timing}ms)`);
          } else {
            // Check if it's a conflict error (flag was created between check and creation)
            if (result.error && result.error.includes('409') || result.error.includes('conflict')) {
              flagCreated = true;
              flagAlreadyExisted = true;
              console.log(Colors.gray(`   ⚠️  Flag was created by another process, will update environment configurations...`));
            } else {
              console.log(`   ❌ Failed: ${result.error}`);
              results.push(result);
              continue; // Skip environment configs if flag creation failed
            }
          }
        } catch (error) {
          const result: ImportResult = {
            key: flag.key,
            success: false,
            error: error instanceof Error ? error.message : String(error)
          };
          results.push(result);
          console.log(`   ❌ Error: ${result.error}`);
          continue; // Skip environment configs if flag creation failed
        }
      } else {
        // Flag already existed - add success result
        results.push({
          key: flag.key,
          success: true,
          timing: 0
        });
      }
      
      // Apply environment configurations if flag exists (created or already existed)
      if (flagCreated && flag.environments && typeof flag.environments === 'object') {
        const envKeys = Object.keys(flag.environments);
        if (envKeys.length > 0) {
          console.log(`   🌍 Applying environment configurations...`);
          
          for (const envKey of envKeys) {
            // Check if environment exists in target project
            if (!existingEnvs.includes(envKey)) {
              console.log(Colors.yellow(`      ⚠️  ${envKey}: Environment not found in target project, skipping`));
              continue;
            }
            
            const envConfig = flag.environments[envKey];
            const success = await applyEnvironmentConfig(
              apiKey,
              domain,
              inputArgs.project,
              createdFlagKey,
              envKey,
              envConfig,
              false
            );
            
            if (success) {
              console.log(Colors.green(`      ✅ ${envKey}: Configuration applied`));
            }
          }
        }
      }
    }

    // Generate and display report
    console.log("\n" + "=".repeat(50));
    const report = generateImportReport(results);
    
    console.log(Colors.blue("📊 Import Report"));
    console.log("================");
    console.log(`Total Flags: ${report.totalFlags}`);
    console.log(`✅ Successful: ${Colors.green(report.successful.toString())}`);
    console.log(`❌ Failed: ${Colors.red(report.failed.toString())}`);
    console.log(`📅 Timestamp: ${report.timestamp}`);
    console.log(`📝 Summary: ${report.summary}`);

    // Save detailed report if requested
    if (inputArgs.output) {
      try {
        await Deno.writeTextFile(inputArgs.output, JSON.stringify(report, null, 2));
        console.log(`\n📄 Detailed report saved to: ${inputArgs.output}`);
      } catch (error) {
        console.error(Colors.red(`\n❌ Failed to save report: ${error}`));
      }
    }

    // Exit with error code if any flags failed
    if (report.failed > 0) {
      Deno.exit(1);
    }

  } catch (error) {
    console.error(Colors.red("❌ Fatal error:"), error instanceof Error ? error.message : String(error));
    Deno.exit(1);
  }
}

if (import.meta.main) {
  main();
}
