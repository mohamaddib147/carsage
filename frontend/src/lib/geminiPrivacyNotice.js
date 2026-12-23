// One shared sentence shown beside every camera-scan button (the Fuel Log's
// pump and odometer scans): both send the photo to Google's Gemini
// API (app/services/llm_client.py), and CarSage only has a free-tier
// GEMINI_API_KEY, not a paid plan.
//
// Sourced from Gemini's own API Additional Terms of Service
// (ai.google.dev/gemini-api/terms, "Unpaid Services" -> "How Google Uses
// Your Data", confirmed live): on the free tier, Google may use submitted
// content to provide/improve/develop its services, and human reviewers
// may read it; Paid Services are explicitly excluded from that. This
// notice exists so that is disclosed at the point a photo is actually
// taken, not just in the Privacy Policy.

import { t } from "../i18n/index.js";
export const GEMINI_PRIVACY_NOTICE =
  t("This photo is sent to Google's Gemini API to read it, then discarded; it's never saved by CarSage. ") +
  t("On Google's free tier (which this app uses), Google may use submitted content to improve its services ") +
  t("and human reviewers may read it.");
