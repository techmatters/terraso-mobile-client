#!/bin/bash
#
# Updates the app version number across all relevant files
# (app.config.ts, package.json, package-lock.json).
#
# Two modes:
#   default    Create a "fix/update-version-to-<v>" branch off origin/main and
#              make the changes there. Refuses to run unless you're on `main`,
#              so it never silently switches you off a feature branch.
#   --in-place Make the version changes on the CURRENT branch — no fetch, no new
#              branch. Use this when cutting a release from a non-main branch.
#
# Usage: npm run update-version -- [--in-place] <version>
#        OR
#        ./scripts/update-version.sh [--in-place] <version>
# Example: npm run update-version -- 1.4.3
#          ./scripts/update-version.sh --in-place 1.4.10
#
# If no version is provided, suggests incrementing the patch version.
#

set -e

# Ensure we're in the dev-client directory
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
cd "$SCRIPT_DIR/.."

# Parse args: an optional --in-place/--here flag plus the version.
IN_PLACE=false
NEW_VERSION=""
for arg in "$@"; do
  case "$arg" in
    --in-place|--here)
      IN_PLACE=true
      ;;
    -*)
      echo "Error: unknown option '$arg'"
      exit 1
      ;;
    *)
      if [ -n "$NEW_VERSION" ]; then
        echo "Error: more than one version given ('$NEW_VERSION', '$arg')"
        exit 1
      fi
      NEW_VERSION="$arg"
      ;;
  esac
done

# Get current version from package.json
CURRENT_VERSION=$(grep '"version":' package.json | head -1 | sed 's/.*"version": "\([^"]*\)".*/\1/')

# Parse current version components
MAJOR=$(echo "$CURRENT_VERSION" | cut -d. -f1)
MINOR=$(echo "$CURRENT_VERSION" | cut -d. -f2)
PATCH=$(echo "$CURRENT_VERSION" | cut -d. -f3)

# If no version provided, suggest next patch version
if [ -z "$NEW_VERSION" ]; then
  SUGGESTED_VERSION="$MAJOR.$MINOR.$((PATCH + 1))"
  echo "Current version: $CURRENT_VERSION"
  echo "Suggested next version: $SUGGESTED_VERSION"
  echo ""
  echo "Usage: npm run update-version -- [--in-place] <version>"
  echo "Example: npm run update-version -- $SUGGESTED_VERSION"
  echo "         npm run update-version -- --in-place $SUGGESTED_VERSION"
  exit 0
fi

# Validate version format (basic check for x.y.z pattern)
if ! echo "$NEW_VERSION" | grep -qE '^[0-9]+\.[0-9]+\.[0-9]+$'; then
  echo "Error: Version must be in format x.y.z (e.g., 1.4.3)"
  exit 1
fi

if [ "$CURRENT_VERSION" = "$NEW_VERSION" ]; then
  echo "Error: Version is already $NEW_VERSION"
  exit 1
fi

# Parse new version components for comparison
NEW_MAJOR=$(echo "$NEW_VERSION" | cut -d. -f1)
NEW_MINOR=$(echo "$NEW_VERSION" | cut -d. -f2)
NEW_PATCH=$(echo "$NEW_VERSION" | cut -d. -f3)

# Compare versions (new must be greater than current)
version_greater() {
  if [ "$NEW_MAJOR" -gt "$MAJOR" ]; then return 0; fi
  if [ "$NEW_MAJOR" -lt "$MAJOR" ]; then return 1; fi
  if [ "$NEW_MINOR" -gt "$MINOR" ]; then return 0; fi
  if [ "$NEW_MINOR" -lt "$MINOR" ]; then return 1; fi
  if [ "$NEW_PATCH" -gt "$PATCH" ]; then return 0; fi
  return 1
}

if ! version_greater; then
  echo "Error: New version ($NEW_VERSION) must be greater than current version ($CURRENT_VERSION)"
  exit 1
fi

CURRENT_BRANCH=$(git rev-parse --abbrev-ref HEAD)

echo "Updating version: $CURRENT_VERSION -> $NEW_VERSION"

if [ "$IN_PLACE" = true ]; then
  echo "Mode: in place on current branch '$CURRENT_BRANCH' (no branch created)."
else
  # Default (branch-off-main) flow: refuse to run from a feature branch so we
  # don't silently check you out onto a new branch and lose your context.
  if [ "$CURRENT_BRANCH" != "main" ]; then
    echo "Error: not on 'main' (currently on '$CURRENT_BRANCH')."
    echo ""
    echo "The default flow creates a version branch from origin/main."
    echo "Either:"
    echo "  - switch to main first, or"
    echo "  - re-run with --in-place to bump THIS branch:"
    echo "      npm run update-version -- --in-place $NEW_VERSION"
    exit 1
  fi
  # Fetch latest and create branch from main
  git fetch origin main
  git checkout -b "fix/update-version-to-$NEW_VERSION" origin/main
fi

# Update app.config.ts
sed -i '' "s/version: '$CURRENT_VERSION'/version: '$NEW_VERSION'/" app.config.ts

# Update package.json (only the top-level version)
jq --indent 2 '.version = "'"$NEW_VERSION"'"' package.json > package.json.tmp && mv package.json.tmp package.json

# Update package-lock.json (only top-level version and packages[""].version)
jq --indent 2 '.version = "'"$NEW_VERSION"'" | .packages[""].version = "'"$NEW_VERSION"'"' package-lock.json > package-lock.json.tmp && mv package-lock.json.tmp package-lock.json

echo ""
echo "Version updated to $NEW_VERSION in:"
echo "  - app.config.ts"
echo "  - package.json"
echo "  - package-lock.json"
echo ""
echo "Now run:"
echo ""
if [ "$IN_PLACE" = true ]; then
  echo "  git add -A && git commit -m \"fix: update version to $NEW_VERSION\""
  echo "  git push"
else
  BRANCH_NAME="fix/update-version-to-$NEW_VERSION"
  echo "  git add -A && git commit -m \"fix: update version to $NEW_VERSION\""
  echo "  git push -u origin $BRANCH_NAME"
fi
