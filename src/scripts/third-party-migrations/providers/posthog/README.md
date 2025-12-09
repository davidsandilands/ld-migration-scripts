# PostHog Migration

This directory contains scripts for migrating feature flags from PostHog to LaunchDarkly.

## Overview

The PostHog migration process consists of two steps:

1. **Export** - Fetch flags from PostHog API and transform to LaunchDarkly format
2. **Import** - Import the exported flags into LaunchDarkly

## Prerequisites

- PostHog API key with read access to feature flags
- PostHog project ID (if you have multiple projects)
- LaunchDarkly API key configured in `config/api_keys.json`
- Target LaunchDarkly project must exist

## Quick Start

### Step 1: Export Flags from PostHog

```bash
# Export flags from PostHog
deno run --allow-net --allow-read --allow-write \
  src/scripts/third-party-migrations/providers/posthog/export_from_posthog.ts \
  -k YOUR_POSTHOG_API_KEY \
  -p YOUR_POSTHOG_PROJECT_ID \
  -o data/third-party-migrations/import-files/posthog-flags.json

# Dry run first (recommended)
deno run --allow-net --allow-read --allow-write \
  src/scripts/third-party-migrations/providers/posthog/export_from_posthog.ts \
  -k YOUR_POSTHOG_API_KEY \
  -p YOUR_POSTHOG_PROJECT_ID \
  -o data/third-party-migrations/import-files/posthog-flags.json \
  -d
```

### Step 2: Import Flags to LaunchDarkly

```bash
# Import the exported flags
deno task import-flags \
  -f data/third-party-migrations/import-files/posthog-flags.json \
  -p YOUR_LAUNCHDARKLY_PROJECT_KEY

# Dry run first (recommended)
deno task import-flags \
  -f data/third-party-migrations/import-files/posthog-flags.json \
  -p YOUR_LAUNCHDARKLY_PROJECT_KEY \
  -d
```

## Using Workflow Orchestrator

You can automate both steps using a workflow configuration:

```yaml
# workflow-posthog-migrate.yaml
workflow:
  steps:
    - posthog-export
    - import-flags

destination:
  projectKey: my-launchdarkly-project

posthogExport:
  apiKey: ${POSTHOG_API_KEY}  # Or set directly
  projectId: YOUR_POSTHOG_PROJECT_ID
  outputFile: data/third-party-migrations/import-files/posthog-flags.json
  dryRun: false

importFlags:
  inputFile: data/third-party-migrations/import-files/posthog-flags.json
  targetProject: my-launchdarkly-project
  dryRun: false
```

Then run:

```bash
deno task workflow -f workflow-posthog-migrate.yaml
```

**Note:** Workflow integration for PostHog export needs to be added to `workflow.ts`. See implementation notes below.

## Command Line Arguments

### export_from_posthog.ts

- `-k, --api-key`: PostHog API key - **Required**
- `-p, --project-id`: PostHog project ID (optional if only one project)
- `-o, --output`: Output file path for exported flags - **Required**
- `-d, --dry-run`: Preview without exporting (optional)

## PostHog API Setup

1. **Get your API key:**
   - Go to PostHog → Settings → Project API Key
   - Copy your Personal API Key or Project API Key

2. **Get your Project ID:**
   - Found in PostHog project settings
   - Or in the URL: `https://app.posthog.com/project/{PROJECT_ID}`

## Data Transformation

The export script transforms PostHog flags to LaunchDarkly format:

- **Flag Key**: Uses PostHog flag key
- **Flag Name**: Uses PostHog flag name
- **Description**: Maps PostHog description
- **Variations**: Converts PostHog variations to LaunchDarkly format
- **Tags**: Preserves PostHog tags

**Note:** Some PostHog-specific features may not have direct LaunchDarkly equivalents:
- PostHog filters/conditions → May need manual configuration in LaunchDarkly
- PostHog multivariate flags → Converted to LaunchDarkly variations
- PostHog rollout percentages → Configured in LaunchDarkly environments

## Limitations

- **Environment-specific settings**: PostHog flags are exported at the project level. Environment-specific configurations (rollout percentages, targeting rules) need to be configured manually in LaunchDarkly after import.

- **PostHog-specific features**: Features unique to PostHog (e.g., specific filter types, experiment tracking) may not be migrated automatically.

- **Segments**: PostHog segments/groups are not automatically migrated. You'll need to recreate these in LaunchDarkly separately.

## Troubleshooting

### API Authentication Errors

```
Error: PostHog API error: 401 Unauthorized
```

- Verify your API key is correct
- Ensure the API key has read access to feature flags
- Check if you need a Personal API Key vs Project API Key

### Project Not Found

```
Error: PostHog API error: 404 Not Found
```

- Verify your Project ID is correct
- Ensure the API key has access to the specified project

### Rate Limiting

If you encounter rate limiting:
- The script includes basic rate limiting
- PostHog API has rate limits - large exports may need to be split into batches
- Consider exporting during off-peak hours

## Implementation Status

⚠️ **This is a template implementation.** The following need to be completed:

- [ ] Implement PostHog API client with proper authentication
- [ ] Map PostHog flag structure to LaunchDarkly format
- [ ] Handle PostHog pagination for large flag sets
- [ ] Transform PostHog variations to LaunchDarkly variations
- [ ] Map PostHog filters/conditions (if applicable)
- [ ] Add workflow integration to `workflow.ts`
- [ ] Add Deno task to `deno.json`
- [ ] Test with real PostHog data
- [ ] Update types.ts with actual PostHog API structure

## See Also

- [PostHog API Documentation](https://posthog.com/docs/api)
- [LaunchDarkly Import Documentation](../README.md)
- Main project README: `../../../README.md`

