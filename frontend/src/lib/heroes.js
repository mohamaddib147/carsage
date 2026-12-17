// Blueprint hero copy and artwork for every view, transcribed from the approved handoff (Remodel/implementation/
// pages.json). Each entry keeps the handoff's asset id as its key. The images are imported, not put in public/, so
// they get hashed names and the year-long immutable cache in public/_headers; importing only yields a URL, so a
// visit downloads the one illustration the current view renders.

import landing from "../assets/blueprint/01-landing.webp";
import landing768 from "../assets/blueprint/01-landing-768.webp";
import landing1152 from "../assets/blueprint/01-landing-1152.webp";
import dashboard from "../assets/blueprint/02-dashboard.webp";
import addCar from "../assets/blueprint/03-add-car.webp";
import carProfile from "../assets/blueprint/04-car-profile.webp";
import tripPlanner from "../assets/blueprint/05-trip-planner.webp";
import fuelLog from "../assets/blueprint/06-fuel-log.webp";
import maintenance from "../assets/blueprint/07-maintenance.webp";
import expenses from "../assets/blueprint/08-expenses.webp";
import advisor from "../assets/blueprint/09-advisor.webp";
import login from "../assets/blueprint/10-login.webp";
import signup from "../assets/blueprint/11-signup.webp";
import forgotPassword from "../assets/blueprint/12-forgot-password.webp";
import resetPassword from "../assets/blueprint/13-reset-password.webp";
import terms from "../assets/blueprint/14-terms.webp";
import privacy from "../assets/blueprint/15-privacy.webp";
import notFound from "../assets/blueprint/16-404.webp";

const SMALL = { width: 768, height: 512 };
const LARGE = { width: 1536, height: 1024 };

// The Landing sedan is the only full-width illustration, so it alone has smaller copies: the browser picks one from
// srcSet and sizes (the wall is 67% of a frame capped at 1680 px, and the full width on phones) and downloads only that.
const LANDING_SRCSET = `${landing768} 768w, ${landing1152} 1152w, ${landing} 1536w`;
const LANDING_SIZES = "(max-width: 700px) 100vw, min(67vw, 1126px)";

/** @type {Record<string, { src: string, srcSet?: string, sizes?: string, width: number, height: number, eyebrow: string, heading: string, description: string, layout: "landing" | "inside" | "account" | "not-found" }>} */
export const HEROES = {
  "01-landing": { src: landing, srcSet: LANDING_SRCSET, sizes: LANDING_SIZES, ...LARGE, layout: "landing", eyebrow: "Built for drivers in Lebanon", heading: "Know your costs. Stay ahead of repairs.", description: "Estimate trip costs with Lebanon’s fuel prices, track fill-ups and see when your next service is due." },
  "02-dashboard": { src: dashboard, ...SMALL, layout: "inside", eyebrow: "Dashboard", heading: "Welcome back", description: "Your mileage, spending and next service at a glance." },
  "03-add-car": { src: addCar, ...SMALL, layout: "inside", eyebrow: "Your garage", heading: "Add your car", description: "Start with the basics. CarSage will look up the specs it can find." },
  "04-car-profile": { src: carProfile, ...SMALL, layout: "inside", eyebrow: "Car profile", heading: "Your car details", description: "View your specifications and keep your car details up to date." },
  "05-trip-planner": { src: tripPlanner, ...SMALL, layout: "inside", eyebrow: "Trip Planner", heading: "Plan a trip", description: "Enter your destination to estimate fuel cost, distance and travel time." },
  "06-fuel-log": { src: fuelLog, ...LARGE, layout: "inside", eyebrow: "Fuel Log", heading: "Track your fill-ups", description: "See what you pay per liter and how far each tank takes you." },
  "07-maintenance": { src: maintenance, ...SMALL, layout: "inside", eyebrow: "Maintenance", heading: "Stay ahead of service", description: "Track recurring work by date or mileage and see what’s due next." },
  "08-expenses": { src: expenses, ...SMALL, layout: "inside", eyebrow: "Expenses", heading: "Where your money goes", description: "Add costs beyond fuel and see your total spending each month." },
  "09-advisor": { src: advisor, ...SMALL, layout: "inside", eyebrow: "AI Advisor", heading: "What’s going on?", description: "Describe a sound, warning light or change in how your car feels." },
  "10-login": { src: login, ...SMALL, layout: "account", eyebrow: "Your garage", heading: "Welcome back", description: "Pick up where you left off." },
  "11-signup": { src: signup, ...SMALL, layout: "account", eyebrow: "Free to join", heading: "Meet your co-pilot", description: "One place for fuel costs, maintenance tracking and advice about your car." },
  "12-forgot-password": { src: forgotPassword, ...SMALL, layout: "account", eyebrow: "Account recovery", heading: "Forgot your password?", description: "Enter your email to request a password reset link." },
  "13-reset-password": { src: resetPassword, ...SMALL, layout: "account", eyebrow: "Account recovery", heading: "A fresh start", description: "Choose a new password to return to your garage." },
  "14-terms": { src: terms, ...SMALL, layout: "inside", eyebrow: "CarSage", heading: "Terms of Service", description: "" },
  "15-privacy": { src: privacy, ...SMALL, layout: "inside", eyebrow: "CarSage", heading: "Privacy Policy", description: "" },
  "16-404": { src: notFound, ...SMALL, layout: "not-found", eyebrow: "Error 404", heading: "A wrong turn", description: "We couldn’t find that page. Let’s get you back on the road." },
};
