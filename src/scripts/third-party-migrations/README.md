# Third-Party Migrations

This directory contains scripts for importing data from external sources into LaunchDarkly (e.g., CSV files, JSON files, other systems).

## Scripts

- **`import_flags_from_external.ts`** - Imports feature flags from JSON or CSV files

## Provider Integrations

For migrating from specific feature flag providers:

- **[PostHog Migration](./providers/posthog/README.md)** - Migrate flags from PostHog to LaunchDarkly
- *More provider integrations coming soon...*

Each provider integration includes:

- API connection and authentication
- Automatic data transformation from provider format to LaunchDarkly format
- Complete migration workflows
- Provider-specific documentation and troubleshooting

**Generic File Import**: If you already have flags in JSON/CSV format, use `import_flags_from_external.ts` directly (see usage below).

## When to Use Third-Party Migrations

Use third-party migration scripts when:

- Importing flags from external systems (not LaunchDarkly)
- Bulk creating flags from spreadsheets or documentation
- Setting up new projects with predefined flags
- Migrating flags from other feature flag systems

For migrating between LaunchDarkly instances, use the scripts in `launchdarkly-migrations/` instead.

## Data Structure

Data is stored in `data/third-party-migrations/`:

- `import-files/` - Template files and user-provided import files
- `reports/` - Import operation reports and logs

## Usage

### Basic Usage

```bash
# Import flags from JSON file
deno task import-flags -f flags.json -p PROJECT_KEY

# Import flags from CSV file
deno task import-flags -f flags.csv -p PROJECT_KEY

# Dry run to validate (recommended first step)
deno task import-flags -f flags.json -p PROJECT_KEY -d

# Import with detailed report
deno task import-flags -f flags.json -p PROJECT_KEY -o report.json

# Use template files (automatically found in import-files directory)
deno task import-flags -f flags_template.json -p PROJECT_KEY -d
```

### Multi-Region and Custom Instance Support

```bash
# Import to EU instance
deno task import-flags -f flags.json -p PROJECT_KEY --domain app.eu.launchdarkly.com

# Import to custom instance
deno task import-flags -f flags.json -p PROJECT_KEY --domain custom.launchdarkly.com
```

### Using Workflow Orchestrator

You can also use the workflow orchestrator for third-party imports:

```bash
deno task workflow -f examples/workflow-third-party.yaml
```

See `examples/workflow-third-party.yaml` for the configuration format.

## Command Line Arguments

- `-f, --file`: Input file path (JSON or CSV format) - **Required**
- `-p, --project`: Target LaunchDarkly project key - **Required**
- `-d, --dry-run`: Validate only, no changes made (optional)
- `-o, --output`: JSON report output file path (optional)
- `--domain`: LaunchDarkly domain (default: `app.launchdarkly.com`). Use `app.eu.launchdarkly.com` for EU instances (optional)

## Important Notes

- **Target project must exist**: The LaunchDarkly project specified with `-p PROJECT_KEY` must already exist
- **API key configuration**: Uses `destination_account_api_key` from `config/api_keys.json`
- **API key permissions**: Your `destination_account_api_key` must have permission to create flags in the target project
- **Rate limiting**: The script automatically handles rate limiting with delays between requests (200ms default)
- **Exit codes**: Returns 0 on success, 1 if any flags failed to import

## File Location

The script automatically looks for import files in the `data/third-party-migrations/import-files/` directory. You can:

- **Use just the filename**: `deno task import-flags -f my_flags.json -p PROJECT_KEY`
- **Provide a full path**: `deno task import-flags -f /path/to/my_flags.json -p PROJECT_KEY`

Place your import files in the designated directory for the best experience.

## Template Files

Template files are provided in the `examples/` folder:

- `examples/flags_template.json` - JSON template with examples of different flag types
- `examples/flags_template.csv` - CSV template with examples of different flag types

⚠️ **Important**: CSV import is only suitable for non-JSON flag types (boolean, string, number). For flags with JSON variations or complex nested structures, use the JSON format instead.

## Supported Formats

- **JSON**: Native JSON arrays of flag objects
- **CSV**: Comma-separated values with headers
- **Flag Types**: boolean, string, number, JSON

## What Gets Created

For each flag in your import file, the script creates:

- **Flag key**: Unique identifier for the flag
- **Flag name**: Display name (defaults to key if not provided)
- **Description**: Optional description text
- **Variations**: Array of possible values for the flag
- **Default variations**: Values used when flag is on/off
- **Tags**: Optional tags for organization

Flags are created in the target project but **not** configured for any environments. You'll need to configure environments separately after import.

## Validation

The script validates all flags before importing. Validation checks:

- **Required fields**: `key`, `kind`, `variations`, `defaultOnVariation`, `defaultOffVariation`
- **Flag key**: Must be non-empty and unique within the import file
- **Flag kind**: Must be one of: `boolean`, `string`, `number`, `json`
- **Variations**: Must not be empty
- **Default variations**: Must exist in the variations array
- **Boolean flags**: Must have exactly 2 variations
- **Duplicate keys**: No duplicate flag keys in the import file

If validation fails, the script exits with error code 1 and displays all validation errors.

## Dry Run Mode

Dry run mode (`-d` flag) validates your import file and shows what would be created without making any changes:

```bash
deno task import-flags -f flags.json -p PROJECT_KEY -d
```

Dry run output shows:

- Flag key
- Flag name
- Flag kind (boolean, string, number, json)
- Variations array
- Default variation indices
- Tags (if any)

Use dry run to verify your import file format before running the actual import.

## Error Handling

### Common Errors

- **File not found**: Input file doesn't exist at the specified path
- **Validation errors**: Flag data doesn't meet requirements (see Validation section)
- **API errors**: LaunchDarkly API returns an error (e.g., flag already exists, invalid project key)
- **Network errors**: Connection issues with LaunchDarkly API

### Conflict Handling

If a flag with the same key already exists in the target project:

- The import will fail for that specific flag
- Other flags will continue to be imported
- The error will be recorded in the report

The script does **not** automatically handle conflicts. You'll need to either:

- Remove existing flags before import
- Use different flag keys
- Manually resolve conflicts after import

### Exit Codes

- **0**: All flags imported successfully
- **1**: One or more flags failed to import, or validation failed

## Import Reports

When using the `-o` flag, a detailed JSON report is generated with:

```json
{
  "totalFlags": 10,
  "successful": 8,
  "failed": 2,
  "results": [
    {
      "key": "flag-key-1",
      "success": true,
      "timing": 245
    },
    {
      "key": "flag-key-2",
      "success": false,
      "error": "HTTP 409: Flag already exists"
    }
  ],
  "summary": "Import completed: 8 successful, 2 failed out of 10 total flags",
  "timestamp": "2025-01-15T10:30:00.000Z"
}
```

The report includes:

- Total number of flags processed
- Success/failure counts
- Individual results with timing and error details
- Summary message
- ISO timestamp

Reports are saved to the specified path (default: `data/third-party-migrations/reports/`).

## Examples

### Example 1: Basic Import

```bash
# 1. Copy template
cp examples/flags_template.json data/third-party-migrations/import-files/my-flags.json

# 2. Edit with your flags
# ... edit my-flags.json ...

# 3. Validate with dry run
deno task import-flags -f my-flags.json -p my-project -d

# 4. Import
deno task import-flags -f my-flags.json -p my-project
```

### Example 2: Import with Report

```bash
deno task import-flags \
  -f my-flags.json \
  -p my-project \
  -o data/third-party-migrations/reports/import-$(date +%Y%m%d).json
```

### Example 3: EU Instance Import

```bash
deno task import-flags \
  -f flags.json \
  -p eu-project \
  --domain app.eu.launchdarkly.com
```

### Example 4: Using Workflow Orchestrator

Create `my-import-workflow.yaml`:

```yaml
workflow:
  steps:
    - third-party-import

destination:
  projectKey: my-project

thirdPartyImport:
  inputFile: data/third-party-migrations/import-files/my-flags.json
  targetProject: my-project
  dryRun: false
  reportOutput: data/third-party-migrations/reports/import-report.json
```

Run with:

```bash
deno task workflow -f my-import-workflow.yaml
```

## See Also

- Main project README: `../../README.md` for complete documentation
- Workflow examples: `../../examples/workflow-third-party.yaml`
- Flag templates: `../../examples/flags_template.json` and `../../examples/flags_template.csv`
