#!/usr/bin/env bash
# One-time setup for the On-Call app's automatic deploys and daily backups.
# Run it once in Google Cloud Shell (console.cloud.google.com, the >_ button), signed in as the project owner.
# Safe to run again: steps that are already done are skipped.
set -u
P=afm-oncall
REPO=camiloara96/oncall
SA=github-deploy@$P.iam.gserviceaccount.com

say(){ printf '\n\033[1;34m▶ %s\033[0m\n' "$1"; }
gcloud config set project "$P" >/dev/null 2>&1
PNUM=$(gcloud projects describe "$P" --format='value(projectNumber)') || { echo "Can't open project $P. Are you signed in as afm.oncall@gmail.com?"; exit 1; }

say "1/5 Turning on the Google services the server code needs (takes a minute)"
gcloud services enable iamcredentials.googleapis.com sts.googleapis.com cloudresourcemanager.googleapis.com \
  cloudfunctions.googleapis.com cloudbuild.googleapis.com artifactregistry.googleapis.com run.googleapis.com \
  eventarc.googleapis.com pubsub.googleapis.com cloudscheduler.googleapis.com secretmanager.googleapis.com \
  firebaserules.googleapis.com firestore.googleapis.com fcm.googleapis.com || exit 1

say "2/5 Creating the deploy robot account"
gcloud iam service-accounts describe "$SA" >/dev/null 2>&1 || \
  gcloud iam service-accounts create github-deploy --display-name="GitHub deploy (On-Call)" || exit 1
for R in firebase.admin cloudfunctions.admin iam.serviceAccountUser run.admin artifactregistry.admin \
         cloudscheduler.admin eventarc.admin secretmanager.admin serviceusage.serviceUsageAdmin \
         resourcemanager.projectIamAdmin datastore.owner; do
  gcloud projects add-iam-policy-binding "$P" --member="serviceAccount:$SA" --role="roles/$R" --condition=None -q >/dev/null || exit 1
done
# The account Google uses to build the server code.
gcloud projects add-iam-policy-binding "$P" --member="serviceAccount:$PNUM-compute@developer.gserviceaccount.com" \
  --role=roles/cloudbuild.builds.builder --condition=None -q >/dev/null || true

say "3/5 Letting GitHub sign in without a key (only $REPO, only the main branch)"
gcloud iam workload-identity-pools describe github --location=global >/dev/null 2>&1 || \
  gcloud iam workload-identity-pools create github --location=global --display-name="GitHub" || exit 1
gcloud iam workload-identity-pools providers describe oncall --location=global --workload-identity-pool=github >/dev/null 2>&1 || \
  gcloud iam workload-identity-pools providers create-oidc oncall --location=global --workload-identity-pool=github \
    --display-name="On-Call repo" --issuer-uri="https://token.actions.githubusercontent.com" \
    --attribute-mapping="google.subject=assertion.sub,attribute.repository=assertion.repository,attribute.ref=assertion.ref" \
    --attribute-condition="assertion.repository=='$REPO' && assertion.ref=='refs/heads/main'" || exit 1
gcloud iam service-accounts add-iam-policy-binding "$SA" --role=roles/iam.workloadIdentityUser \
  --member="principalSet://iam.googleapis.com/projects/$PNUM/locations/global/workloadIdentityPools/github/attribute.repository/$REPO" -q >/dev/null || exit 1

say "4/5 Daily database backups (kept 14 days)"
if gcloud firestore backups schedules list --database='(default)' --format='value(name)' 2>/dev/null | grep -q .; then
  echo "Already set."
else
  gcloud firestore backups schedules create --database='(default)' --recurrence=daily --retention=14d || echo "Couldn't set backups; tell Claude."
fi

say "5/5 Checking"
[ "$PNUM" = "531944281879" ] || echo "Note for Claude: project number is $PNUM (expected 531944281879)."
printf '\n\033[1;32m✅ Done. Tell Claude "setup done".\033[0m\n\n'
