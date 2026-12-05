#!/usr/bin/env bash
# Builds and deploys the AWS side (server/template.yaml) with the settings below.
#
# GitHub runs this after every merge to main that touches server/ or scripts/hoodmap/
# (.github/workflows/deploy-aws.yml). You can also run it yourself, from a computer
# signed in to AWS or from AWS CloudShell:   ./server/deploy.sh
#
# The settings live here, so changing one is a pull request like any other change.
# Settings not listed (ContactEmail, BudgetEmail, MaxConcurrency) keep whatever you
# chose in your last `sam deploy --guided`; the emails stay out of git.
#
# How fresh: OpenStreetMap answers are kept 90 days, and each city's map is rebuilt
# twice a year (docs/HOW-IT-WORKS.md, "How fresh is it?").
#
# The cost breaker switches the AWS side off when the estimated spending passes $1 in an
# hour or $5 in a day, or the month's actual bill passes $20 (server/README.md, "The cost
# breaker"). A normal day costs well under $1. Raise BreakerDaily before queuing every city
# at once (about $5 of builds).
set -euo pipefail
cd "$(dirname "$0")"

STACK="${WNIT_STACK:-wnit}"
REGION="${WNIT_REGION:-us-east-1}"

sam build
sam deploy \
  --stack-name "$STACK" \
  --region "$REGION" \
  --resolve-s3 \
  --capabilities CAPABILITY_IAM \
  --no-confirm-changeset \
  --no-fail-on-empty-changeset \
  --parameter-overrides \
    'SiteUrl="https://whatneighborhoodisthis.com/"' \
    'AllowedOrigins="https://whatneighborhoodisthis.com"' \
    'DailyBuilds="40"' \
    'CacheDays="90"' \
    'RebuildDays="182"' \
    'SeedSchedule="rate(1 day)"' \
    'SeedBatch="10"' \
    'BreakerHourly="1"' \
    'BreakerDaily="5"' \
    'BreakerMonthly="20"'
