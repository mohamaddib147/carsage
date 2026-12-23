// Car Profile screen — displays a saved car's specs and lets the owner
// edit or delete it. Reached either as /cars/mine (the logged-in user's
// own car, looked up by user_id — MVP is one car per user) or
// /cars/:carId (a specific car, e.g. right after onboarding, or from the
// Dashboard's car list once a user has more than one). Both paths rely
// on the `cars` RLS policies to keep this scoped to the owner. Deleting
// a car cascades to its `trips` rows and nulls out any
// `advisor_conversations.car_id` referencing it (CAR-38) — both handled
// by the DB's own foreign key rules, not application code.
// CAR-58: the car's photo (a short-lived signed URL from the private
// `car-photos` Storage bucket, via lib/carPhoto.js — the bucket has no
// permanent public URL) fills the round identity icon beside the car's
// name when one is set; with none, that same circle just shows the usual
// `BrandBadge`/car-icon fallback, same as before this feature existed — no
// separate photo box is shown at all with no photo. A small camera-icon
// button on the circle (always present) adds/changes it; a trash-icon
// button (once a photo exists) removes it. Replacing a photo uploads the
// new one, saves its path on the row, THEN deletes the old object (never
// the other order — a mid-upload failure must never leave the car with
// no photo at all).

import { useEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { useScrollToAlert } from "../lib/scrollToAlert.js";
import { Link, useNavigate, useParams } from "react-router-dom";
import PageShell from "../components/PageShell.jsx";
import { useAuth } from "../auth/useAuth.js";
import { supabase } from "../lib/supabaseClient.js";
import {
  LIMITS,
  describeActionError,
  describeSaveError,
  getCarFieldErrors,
  cleanVinInput,
} from "../lib/limits.js";
import { deleteCarPhoto, getCarPhotoError, getCarPhotoUrl, uploadCarPhoto } from "../lib/carPhoto.js";
import { getTankCapacityError } from "../lib/tankCapacity.js";
import { formatDrivetrain, formatTransmission } from "../lib/carFormat.js";
import { GASOLINE_GRADES, priceBucketForFuelType } from "../lib/fuelLog.js";
import { useActiveCar } from "../theme/useActiveCar.js";
import BrandBadge from "../theme/BrandBadge.jsx";
import { hasBrandBadge } from "../theme/brandAssets.js";
import { Check } from "../components/icons.jsx";
import { CalendarDays, Camera, Car, Cog, Cylinder, Fuel, Gauge, Hash, IdCard, Repeat, Settings2, Tag, Trash2, Wrench } from "../components/iconsMore.jsx";
import { keepOrder, t } from "../i18n/index.js";

// QA fix: letters, digits, hyphens and underscores only (a real id is a UUID; tests use short ones).
const CAR_ID_PATTERN = /^[A-Za-z0-9_-]+$/;

/** Small camera icon for the photo overlay's "add/change" button. */
function CameraIcon({ size = 16 }) {
  return <Camera size={size} />;
}

/** Small trash icon for the photo overlay's "remove" button. */
function TrashIcon({ size = 16 }) {
  return <Trash2 size={size} />;
}

const FUEL_TYPE_OPTIONS = [
  "Gasoline",
  "Diesel",
  "Hybrid",
  "Electric",
  "Other",
];

const FIELD_LABELS = {
  make: t("Make"),
  model: t("Model"),
  year: t("Year"),
  engine_type: t("Engine Type"),
  fuel_type: t("Fuel Type"),
  fuel_efficiency: t("Fuel Efficiency (km/L)"),
  preferred_fuel_grade: t("Gasoline Grade"),
  cylinders: t("Cylinders"),
  fuel_tank_capacity_liters: t("Fuel Tank Capacity (L)"),
  drivetrain: t("Drivetrain"),
  transmission: t("Transmission"),
  license_plate: t("License Plate"),
  vin: t("VIN"),
};

// Purely decorative row icons for the specifications list — aria-hidden,
// never part of the field's text content, so they can't affect the
// isolated per-field text nodes tests rely on.
const FIELD_ICONS = {
  make: Car,
  model: Tag,
  year: CalendarDays,
  engine_type: Wrench,
  fuel_type: Fuel,
  fuel_efficiency: Gauge,
  preferred_fuel_grade: Fuel,
  cylinders: Cog,
  fuel_tank_capacity_liters: Cylinder,
  drivetrain: Settings2,
  transmission: Repeat,
  license_plate: IdCard,
  vin: Hash,
};

// The spec rows, grouped (Blueprint spec sheet). Each group is its own <dl> under a heading, in the order the
// page reads, so the two-column layout on a wide screen keeps DOM order equal to visual order.
const SPEC_GROUPS = [
  { title: t("Identity"), fields: ["make", "model", "year", "license_plate", "vin"] },
  { title: t("Engine and drive"), fields: ["engine_type", "cylinders", "drivetrain", "transmission"] },
  { title: t("Fuel"), fields: ["fuel_type", "preferred_fuel_grade", "fuel_efficiency", "fuel_tank_capacity_liters"] },
];

/**
 * The gasoline grade a car uses, as shown ("Gasoline 98"), or null for a car whose fuel type has no grade to choose
 * (Diesel, Electric, or none yet).
 * @param {string} fuelType - cars.fuel_type.
 * @param {string | null} [preferred] - cars.preferred_fuel_grade.
 * @returns {string | null}
 */
function gradeLabel(fuelType, preferred = null) {
  return fuelType ? GASOLINE_GRADES[priceBucketForFuelType(fuelType, preferred)] ?? null : null;
}

/**
 * The text shown for one spec row: drivetrain and transmission go through the shared display formatters, the rest is
 * shown as stored. A value of 0 (cylinders, say) is a value, not a blank.
 * @param {keyof typeof FIELD_LABELS} field
 * @param {object} car - a `cars` row.
 * @returns {string | null} the text, or null when the car has nothing set for this spec.
 */
function specText(field, car) {
  const value =
    field === "preferred_fuel_grade" ? gradeLabel(car.fuel_type, car.preferred_fuel_grade)
    : field === "drivetrain" ? formatDrivetrain(car.drivetrain)
    : field === "fuel_type" ? car.fuel_type && t(car.fuel_type)
    : field === "transmission" ? formatTransmission(car.transmission)
    : car[field];
  const text = String(value ?? "").trim();
  return text === "" ? null : text;
}

/** Converts a car row into edit-form string values (never null, for controlled inputs). */
function toFormValues(car) {
  return {
    make: car.make ?? "",
    model: car.model ?? "",
    year: String(car.year ?? ""),
    engine_type: car.engine_type ?? "",
    fuel_type: car.fuel_type ?? "",
    fuel_efficiency: car.fuel_efficiency == null ? "" : String(car.fuel_efficiency),
    preferred_fuel_grade: car.preferred_fuel_grade ?? "95_octane",
    cylinders: car.cylinders == null ? "" : String(car.cylinders),
    fuel_tank_capacity_liters:
      car.fuel_tank_capacity_liters == null
        ? ""
        : String(car.fuel_tank_capacity_liters),
    drivetrain: car.drivetrain ?? "",
    transmission: car.transmission ?? "",
    license_plate: car.license_plate ?? "",
    vin: car.vin ?? "",
  };
}

/**
 * Validates the required fields (Make, Model, Year, Fuel Type), same
 * rules as Car Onboarding.
 * @param {object} form - the edit form's values.
 * @param {string} savedVin - the car's saved VIN. A VIN left as it is is not re-checked, so an older VIN that
 *   would not pass today's rule does not block changing another field; a changed VIN must pass.
 * @returns {Record<string, string>}
 */
function validate(form, savedVin) {
  const errors = {};
  if (!form.make.trim()) errors.make = t("Make is required.");
  if (!form.model.trim()) errors.model = t("Model is required.");
  if (!form.fuel_type) errors.fuel_type = t("Fuel type is required.");

  const currentYear = new Date().getFullYear();
  if (!form.year.trim()) {
    errors.year = t("Year is required.");
  } else {
    const yearNumber = Number(form.year);
    if (!Number.isInteger(yearNumber) || yearNumber < 1900 || yearNumber > currentYear + 1) {
      errors.year = t`Enter a valid year between 1900 and ${currentYear + 1}.`;
    }
  }

  if (form.fuel_efficiency.trim()) {
    const efficiencyNumber = Number(form.fuel_efficiency);
    if (!Number.isFinite(efficiencyNumber) || efficiencyNumber <= 0) {
      errors.fuel_efficiency = t("Fuel efficiency must be a positive number.");
    }
  }

  if (form.cylinders.trim()) {
    const cylindersNumber = Number(form.cylinders);
    if (!Number.isInteger(cylindersNumber) || cylindersNumber <= 0) {
      errors.cylinders = t("Cylinders must be a positive whole number.");
    }
  }

  if (form.fuel_tank_capacity_liters.trim()) {
    const capacityError = getTankCapacityError(form.fuel_tank_capacity_liters);
    if (capacityError) errors.fuel_tank_capacity_liters = capacityError;
  }

  // Length / range limits shared with the server (lib/limits.js); the checks
  // above (required, positive) keep their own messages when they already apply.
  const FIELD_NAME = { engineType: "engine_type", licensePlate: "license_plate", fuelEfficiency: "fuel_efficiency" };
  const sharedErrors = getCarFieldErrors({
    make: form.make,
    model: form.model,
    engineType: form.engine_type,
    drivetrain: form.drivetrain,
    transmission: form.transmission,
    licensePlate: form.license_plate,
    vin: form.vin.trim() === savedVin ? "" : form.vin,
    fuelEfficiency: form.fuel_efficiency,
    cylinders: form.cylinders,
  });
  for (const [field, message] of Object.entries(sharedErrors)) {
    const formField = FIELD_NAME[field] ?? field;
    if (!errors[formField]) errors[formField] = message;
  }

  return errors;
}

/**
 * Car Profile screen: shows the saved specs for the user's car, with an
 * Edit mode that updates any field. Shows an empty state (linking to Car
 * Onboarding) when the user has no car yet.
 * @returns {JSX.Element}
 */
function CarProfilePage() {
  const { carId } = useParams();
  const { user } = useAuth();
  const navigate = useNavigate();
  const { setActiveCarId } = useActiveCar();

  const [car, setCar] = useState(null);
  const [loading, setLoading] = useState(true);
  const [notFound, setNotFound] = useState(false);
  // QA fix: why a car named in the URL could not be shown: "missing" (not one of this user's cars, or no such car) or
  // "failed" (the request itself failed). Separate from `notFound`, which is "this user has no car at all".
  const [problem, setProblem] = useState("");
  const [isEditing, setIsEditing] = useState(false);
  const [form, setForm] = useState(null);
  const [fieldErrors, setFieldErrors] = useState({});
  const [saveError, setSaveError] = useState("");
  // QA fix: scrolls the first message into view when a tap on Save stops with one (see lib/scrollToAlert.js).
  const scrollToAlert = useScrollToAlert();
  const [saving, setSaving] = useState(false);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [deleteError, setDeleteError] = useState("");
  const [deleting, setDeleting] = useState(false);

  // Mentor feedback (no Jira task): browse the user's other cars from here
  // (previously Car Profile only ever showed one), and pick which one it
  // opens on by default (previously always the oldest, with no way to
  // change it — see docs/db_migrations/2026-09-25_profiles_default_car.sql).
  const [allCars, setAllCars] = useState([]);
  const [defaultCarId, setDefaultCarId] = useState(null);
  const [settingDefault, setSettingDefault] = useState(false);
  const [defaultError, setDefaultError] = useState("");

  // CAR-58: the car's photo, as a short-lived signed URL (the `car-photos`
  // bucket is private — there is no plain, permanent URL for a photo).
  // `photoLoading` covers both an upload-in-progress and a remove-in-
  // progress, so the controls disable either way; `photoError` is a plain
  // message for any failure (upload, delete, or the row update).
  const [photoUrl, setPhotoUrl] = useState(null);
  const [photoLoading, setPhotoLoading] = useState(false);
  const [photoError, setPhotoError] = useState("");
  const photoFileInputRef = useRef(null);

  useEffect(() => {
    // Guards against rendering before the auth session has resolved. In
    // practice ProtectedRoute already guarantees `user` is set before
    // this page mounts, but this keeps the component safe on its own.
    if (!user) return;

    let cancelled = false;

    // Reads the car(s) and sets what to show. It may throw; loadCar below makes sure the page never stays on "Loading".
    async function readCar() {
      // QA fix: an id with characters no car id has (a quote, a space, "=") cannot be a car; say so without asking the
      // database, which would only answer 400.
      if (carId && !CAR_ID_PATTERN.test(carId)) {
        setCar(null);
        setProblem("missing");
        return;
      }

      // The switcher's own light-weight list (also used to resolve which
      // car /cars/mine opens on) and the saved default, loaded together.
      const [{ data: carsData, error: carsError }, { data: profile }] = await Promise.all([
        supabase
          .from("cars")
          .select("id, make, model, year")
          .eq("user_id", user.id)
          .order("created_at", { ascending: true }),
        supabase.from("profiles").select("default_car_id").eq("id", user.id).maybeSingle(),
      ]);

      if (cancelled) return;
      if (carsError) {
        setCar(null);
        setProblem("failed");
        return;
      }
      const loadedCars = carsData ?? [];
      const loadedDefaultId = profile?.default_car_id ?? null;
      setAllCars(loadedCars);
      setDefaultCarId(loadedDefaultId);

      // /cars/mine: open on the default car if one is still in the list,
      // else the oldest car, same as before this feature existed.
      const targetId =
        carId ?? loadedCars.find((c) => c.id === loadedDefaultId)?.id ?? loadedCars[0]?.id;

      if (!targetId) {
        setCar(null);
        setNotFound(true);
        return;
      }

      const { data, error } = await supabase.from("cars").select("*").eq("id", targetId).maybeSingle();
      if (cancelled) return;

      if (error) {
        // Postgres 22P02 = "invalid input syntax for type uuid": the id is not a car id at all.
        setCar(null);
        setProblem(error.code === "22P02" ? "missing" : "failed");
      } else if (data) {
        setCar(data);
      } else {
        // RLS hides other users' cars, so someone else's car looks exactly like one that does not exist.
        setCar(null);
        if (carId) setProblem("missing");
        else setNotFound(true);
      }
    }

    async function loadCar() {
      // Any other way the shown car changes (a link to another /cars/:id, the user changing) also closes the delete step.
      setConfirmingDelete(false);
      setDeleteError("");
      setLoading(true);
      setNotFound(false);
      setProblem("");
      try {
        await readCar();
      } catch {
        if (!cancelled) {
          setCar(null);
          setProblem("failed");
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    }

    loadCar();
    return () => {
      cancelled = true;
    };
  }, [carId, user]);

  // CAR-55: viewing a car's profile makes it the active car for site-wide
  // brand theming, same as picking it in a car selector elsewhere.
  useEffect(() => {
    if (car) setActiveCarId(car.id, car.make);
  }, [car, setActiveCarId]);

  // CAR-58: (re)loads the signed URL whenever the car's stored photo path
  // changes (a fresh car, a newly uploaded photo, or one just removed).
  useEffect(() => {
    let cancelled = false;
    getCarPhotoUrl(car?.photo_path).then((url) => {
      if (!cancelled) setPhotoUrl(url);
    });
    return () => {
      cancelled = true;
    };
  }, [car?.photo_path]);

  /**
   * Uploads a newly picked photo, replacing any existing one: the old
   * object is deleted only after the new one is successfully saved on the
   * row, so a failure midway never leaves the car with no photo at all.
   * @param {import('react').ChangeEvent<HTMLInputElement>} event
   */
  async function handlePhotoChange(event) {
    const file = event.target.files?.[0];
    if (!file) return;

    setPhotoError("");
    const clientError = getCarPhotoError(file);
    if (clientError) {
      setPhotoError(clientError);
      if (photoFileInputRef.current) photoFileInputRef.current.value = "";
      return;
    }

    setPhotoLoading(true);
    try {
      const previousPath = car.photo_path;
      const { path, error: uploadError } = await uploadCarPhoto(user.id, car.id, file);
      if (uploadError) {
        setPhotoError(t("Could not upload that photo. Please try again."));
        return;
      }

      const { data, error: saveError } = await supabase
        .from("cars")
        .update({ photo_path: path })
        .eq("id", car.id)
        .select()
        .single();

      if (saveError) {
        setPhotoError(describeSaveError(saveError));
        await deleteCarPhoto(path); // don't leave the just-uploaded object orphaned
        return;
      }

      setCar(data);
      await deleteCarPhoto(previousPath); // only after the new photo is safely saved
    } finally {
      setPhotoLoading(false);
      if (photoFileInputRef.current) photoFileInputRef.current.value = "";
    }
  }

  /** Clears the car's photo: the row first, then the now-unreferenced storage object. */
  async function handleRemovePhoto() {
    setPhotoError("");
    setPhotoLoading(true);
    try {
      const previousPath = car.photo_path;
      const { data, error } = await supabase
        .from("cars")
        .update({ photo_path: null })
        .eq("id", car.id)
        .select()
        .single();

      if (error) {
        setPhotoError(describeSaveError(error));
        return;
      }

      setCar(data);
      await deleteCarPhoto(previousPath);
    } finally {
      setPhotoLoading(false);
    }
  }

  /** Switching cars navigates to that car's own profile URL. */
  function handleSwitchCar(event) {
    const nextId = event.target.value;
    // An open delete confirmation belongs to the car it was opened for, so it closes when the car changes.
    setConfirmingDelete(false);
    setDeleteError("");
    if (nextId) navigate(`/cars/${nextId}`);
  }

  /** Marks the car currently being viewed as the one Car Profile opens on by default. */
  async function handleSetDefault() {
    setSettingDefault(true);
    setDefaultError("");
    const { error } = await supabase
      .from("profiles")
      .update({ default_car_id: car.id })
      .eq("id", user.id);

    if (error) {
      setDefaultError(t("Couldn't save that, try again."));
    } else {
      setDefaultCarId(car.id);
    }
    setSettingDefault(false);
  }

  function startEditing() {
    setConfirmingDelete(false);
    setDeleteError("");
    setForm(toFormValues(car));
    setFieldErrors({});
    setSaveError("");
    setIsEditing(true);
  }

  function cancelEditing() {
    setIsEditing(false);
  }

  /** Deletes the current car (CAR-38). Its trips, fuel log entries,
   * maintenance items (and their history) and expenses go with it through
   * ON DELETE CASCADE; Advisor conversations are kept (SET NULL). The
   * confirmation copy below lists all of it, since fuel log entries can't be
   * deleted any other way. The car's photo file is not covered by any
   * cascade, so it is removed from Storage once the row is gone. */
  async function handleDelete() {
    setDeleteError("");
    setDeleting(true);
    try {
      const { error } = await supabase.from("cars").delete().eq("id", car.id);
      if (error) {
        setDeleteError(describeActionError(error, t("Could not delete this car. Please try again.")));
        return;
      }
      await deleteCarPhoto(car.photo_path);
      navigate("/dashboard", { replace: true });
    } finally {
      setDeleting(false);
    }
  }

  /**
   * Change handler for one form field; a VIN is cleaned on the way in (cleanVinInput).
   * @param {keyof typeof FIELD_LABELS} field
   * @returns {(event: import('react').SyntheticEvent<HTMLInputElement | HTMLSelectElement>) => void}
   */
  function handleChange(field) {
    return (event) => {
      const value = field === "vin" ? cleanVinInput(event.target, form.vin) : event.target.value;
      setForm((previous) => ({ ...previous, [field]: value }));
    };
  }

  /** @param {import('react').FormEvent} event */
  async function handleSave(event) {
    event.preventDefault();
    setSaveError("");

    const errors = validate(form, (car.vin ?? "").trim());
    setFieldErrors(errors);
    if (Object.keys(errors).length > 0) {
      scrollToAlert(event.currentTarget);
      return;
    }

    setSaving(true);
    try {
      const { data, error } = await supabase
        .from("cars")
        .update({
          make: form.make.trim(),
          model: form.model.trim(),
          year: Number(form.year),
          engine_type: form.engine_type.trim() || null,
          fuel_type: form.fuel_type,
          // Only a gasoline-type car has a grade to choose; diesel and electric store none.
          preferred_fuel_grade: gradeLabel(form.fuel_type) ? form.preferred_fuel_grade : null,
          fuel_efficiency: form.fuel_efficiency.trim()
            ? Number(form.fuel_efficiency)
            : null,
          cylinders: form.cylinders.trim() ? Number(form.cylinders) : null,
          fuel_tank_capacity_liters: form.fuel_tank_capacity_liters.trim()
            ? Number(form.fuel_tank_capacity_liters)
            : null,
          drivetrain: form.drivetrain.trim() || null,
          transmission: form.transmission.trim() || null,
          license_plate: form.license_plate.trim() || null,
          vin: form.vin.trim().toUpperCase() || null,
        })
        .eq("id", car.id)
        .select()
        .single();

      if (error) {
        setSaveError(describeSaveError(error));
        scrollToAlert();
        return;
      }

      setCar(data);
      setIsEditing(false);
    } finally {
      setSaving(false);
    }
  }

  if (loading) {
    return (
      <PageShell art="04-car-profile">
        <p role="status" className="sr-only">{t("Loading your car...")}</p>
        <div className="profile-header" aria-hidden="true">
          <span className="skeleton-bar skeleton-bar--avatar" />
          <div className="profile-header__info skeleton-stack">
            <div className="skeleton-bar skeleton-bar--w-40 skeleton-bar--h-lg" />
            <div className="skeleton-bar skeleton-bar--w-25 skeleton-bar--h-sm" />
          </div>
        </div>
        <div className="skeleton-stack skeleton-stack--section" aria-hidden="true">
          <div className="skeleton-bar skeleton-bar--card" />
        </div>
      </PageShell>
    );
  }

  if (problem) {
    const missing = problem === "missing";
    return (
      <PageShell art="04-car-profile" title={missing ? t("Car not found") : t("Couldn't load this car")} description={missing ? t("That car doesn't exist, or it isn't one of yours.") : t("Check your connection and try again.")}>
        <Link className="btn-primary" to="/dashboard">
          {t("Go to Dashboard")}
        </Link>{" "}
        <Link className="maintenance-link-btn" to="/cars/mine">
          {t("View your cars")}
        </Link>
      </PageShell>
    );
  }

  if (notFound) {
    return (
      <PageShell art="04-car-profile" description={t("You haven't added a car yet.")}>
        <Link className="btn-primary" to="/cars/new">
          {t("Add Your Car")}
        </Link>
      </PageShell>
    );
  }

  if (isEditing) {
    return (
      <PageShell art="04-car-profile" title={t("Edit Car")} description={`${car.make} ${car.model}`}>
        <form onSubmit={handleSave} noValidate className="car-form">
          <div className="form-grid">
            <div className="form-field">
              <label htmlFor="make">{t("Make *")}</label>
              <input id="make" placeholder={t("e.g. Toyota")} type="text" maxLength={LIMITS.MAKE_MODEL} value={form.make} onChange={handleChange("make")} />
              {fieldErrors.make && (
                <p role="alert" className="auth-form__error">{fieldErrors.make}</p>
              )}
            </div>

            <div className="form-field">
              <label htmlFor="model">{t("Model *")}</label>
              <input id="model" placeholder={t("e.g. Corolla")} type="text" maxLength={LIMITS.MAKE_MODEL} value={form.model} onChange={handleChange("model")} />
              {fieldErrors.model && (
                <p role="alert" className="auth-form__error">{fieldErrors.model}</p>
              )}
            </div>

            <div className="form-field">
              <label htmlFor="year">{t("Year *")}</label>
              <input id="year" placeholder={t("e.g. 2020")} type="number" value={form.year} onChange={handleChange("year")} />
              {fieldErrors.year && (
                <p role="alert" className="auth-form__error">{fieldErrors.year}</p>
              )}
            </div>

            <div className="form-field">
              <label htmlFor="engine_type">{t("Engine Type")}</label>
              <input
                id="engine_type"
                placeholder={t("e.g. 2.5L Inline-4")}
                type="text" maxLength={LIMITS.ENGINE_TYPE}
                value={form.engine_type}
                onChange={handleChange("engine_type")}
              />
              {fieldErrors.engine_type && (
                <p role="alert" className="auth-form__error">
                  {fieldErrors.engine_type}
                </p>
              )}
            </div>

            <div className="form-field">
              <label htmlFor="fuel_type">{t("Fuel Type *")}</label>
              <select
                id="fuel_type"
                value={form.fuel_type}
                onChange={handleChange("fuel_type")}
              >
                <option value="">{t("Select a fuel type")}</option>
                {FUEL_TYPE_OPTIONS.map((option) => (
                  <option key={option} value={option}>
                    {t(option)}
                  </option>
                ))}
              </select>
              {fieldErrors.fuel_type && (
                <p role="alert" className="auth-form__error">{fieldErrors.fuel_type}</p>
              )}
            </div>

            {gradeLabel(form.fuel_type) && (
              <div className="form-field">
                <label htmlFor="preferred_fuel_grade">{t("Gasoline Grade")}</label>
                <select
                  id="preferred_fuel_grade"
                  aria-describedby="preferredFuelGradeHint"
                  value={form.preferred_fuel_grade}
                  onChange={handleChange("preferred_fuel_grade")}
                >
                  {Object.entries(GASOLINE_GRADES).map(([value, label]) => (
                    <option key={value} value={value}>{label}</option>
                  ))}
                </select>
                <p id="preferredFuelGradeHint" className="form-field__hint">
                  {t("The grade you usually buy. Fuel Log and Trip Planner use its weekly price.")}
                </p>
              </div>
            )}

            <div className="form-field">
              <label htmlFor="fuel_efficiency">{t("Fuel Efficiency (km/L)")}</label>
              <input
                id="fuel_efficiency"
                placeholder={t("e.g. 11.5")}
                type="number" max={LIMITS.MAX_FUEL_EFFICIENCY}
                step="0.1"
                value={form.fuel_efficiency}
                onChange={handleChange("fuel_efficiency")}
              />
              {fieldErrors.fuel_efficiency && (
                <p role="alert" className="auth-form__error">{fieldErrors.fuel_efficiency}</p>
              )}
            </div>

            <div className="form-field">
              <label htmlFor="cylinders">{t("Cylinders")}</label>
              <input
                id="cylinders"
                placeholder={t("e.g. 4")}
                type="number" max={LIMITS.MAX_CYLINDERS}
                value={form.cylinders}
                onChange={handleChange("cylinders")}
              />
              {fieldErrors.cylinders && (
                <p role="alert" className="auth-form__error">{fieldErrors.cylinders}</p>
              )}
            </div>

            <div className="form-field">
              <label htmlFor="fuel_tank_capacity_liters">{t("Fuel Tank Capacity (L)")}</label>
              <input
                id="fuel_tank_capacity_liters"
                placeholder={t("e.g. 50")}
                type="number"
                min="1"
                step="0.1"
                value={form.fuel_tank_capacity_liters}
                onChange={handleChange("fuel_tank_capacity_liters")}
              />
              {fieldErrors.fuel_tank_capacity_liters && (
                <p role="alert" className="auth-form__error">
                  {fieldErrors.fuel_tank_capacity_liters}
                </p>
              )}
            </div>

            <div className="form-field">
              <label htmlFor="drivetrain">{t("Drivetrain")}</label>
              <input
                id="drivetrain"
                placeholder={t("e.g. fwd, rwd, awd")}
                type="text" maxLength={LIMITS.DRIVETRAIN}
                value={form.drivetrain}
                onChange={handleChange("drivetrain")}
              />
              {fieldErrors.drivetrain && (
                <p role="alert" className="auth-form__error">
                  {fieldErrors.drivetrain}
                </p>
              )}
            </div>

            <div className="form-field">
              <label htmlFor="transmission">{t("Transmission")}</label>
              <input
                id="transmission"
                placeholder={t("e.g. Automatic")}
                type="text" maxLength={LIMITS.TRANSMISSION}
                value={form.transmission}
                onChange={handleChange("transmission")}
              />
              {fieldErrors.transmission && (
                <p role="alert" className="auth-form__error">
                  {fieldErrors.transmission}
                </p>
              )}
            </div>

            <div className="form-field">
              <label htmlFor="license_plate">{t("License Plate")}</label>
              <input
                id="license_plate"
                placeholder={t("e.g. 7XYZ890")}
                type="text" maxLength={LIMITS.LICENSE_PLATE}
                value={form.license_plate}
                onChange={handleChange("license_plate")}
              />
              {fieldErrors.license_plate && (
                <p role="alert" className="auth-form__error">
                  {fieldErrors.license_plate}
                </p>
              )}
            </div>

            <div className="form-field">
              <label htmlFor="vin">{t("VIN")}</label>
              <input id="vin" placeholder={t("e.g. 4S4BSANC8M3801249")} type="text" value={form.vin} onChange={handleChange("vin")} />
              {fieldErrors.vin && (
                <p role="alert" className="auth-form__error">
                  {fieldErrors.vin}
                </p>
              )}
            </div>
          </div>

          {saveError && (
            <p role="alert" className="auth-form__error">{saveError}</p>
          )}

          <div className="car-profile__actions">
            <button className="btn-primary" type="submit" disabled={saving}>
              {t("Save")}
            </button>
            <button className="btn-secondary" type="button" onClick={cancelEditing} disabled={saving}>
              {t("Cancel")}
            </button>
          </div>
        </form>
      </PageShell>
    );
  }

  const headerMeta = [car.year, car.fuel_type && t(car.fuel_type)].filter(Boolean).join(" · ");
  const isDefault = defaultCarId === car.id;

  return (
    <PageShell art="04-car-profile">
    <div className="profile-page">
      {photoError && (
        <p role="alert" className="auth-form__error">
          {photoError}
        </p>
      )}

      <div className="profile-header">
        <span className="profile-header__icon">
          {photoUrl ? (
            <img className="profile-header__photo" src={photoUrl} alt={`${car.make} ${car.model}`} />
          ) : hasBrandBadge(car.make) ? (
            <BrandBadge make={car.make} size={32} />
          ) : (
            <Car size={28} />
          )}
          <label
            className="overlay-icon-btn overlay-icon-btn--sm overlay-icon-btn--change"
            htmlFor="carPhotoFile"
            title={photoUrl ? t("Change photo") : t("Add photo")}
          >
            {/* Visually hidden text, not aria-label: aria-label is not allowed on a <label>. */}
            <span className="sr-only">{photoUrl ? t("Change photo") : t("Add photo")}</span>
            <CameraIcon size={11} />
          </label>
          <input
            id="carPhotoFile"
            ref={photoFileInputRef}
            className="sr-only"
            type="file"
            accept="image/jpeg,image/png,image/webp,image/heic,image/heif"
            disabled={photoLoading}
            onChange={handlePhotoChange}
          />
          {photoUrl && (
            <button
              type="button"
              className="overlay-icon-btn overlay-icon-btn--sm overlay-icon-btn--remove"
              onClick={handleRemovePhoto}
              disabled={photoLoading}
              aria-label={t("Remove photo")}
              title={t("Remove photo")}
            >
              <TrashIcon size={11} />
            </button>
          )}
        </span>
        <div className="profile-header__info">
          {/* The real vehicle heading, under the hero's h1 (Blueprint remodel). */}
          <h2 className="profile-header__title">
            {keepOrder(`${car.make} ${car.model}`)}
          </h2>
          {headerMeta && <p className="profile-header__meta">{headerMeta}</p>}
        </div>
        {allCars.length > 1 && (
          <div className="car-profile__default">
            {isDefault ? (
              <span className="car-profile__default-badge">
                <Check size={16} /> {t("Default car")}
              </span>
            ) : (
              <button
                type="button"
                className="car-profile__default-btn"
                onClick={handleSetDefault}
                disabled={settingDefault}
              >
                {settingDefault ? t("Saving...") : t("Set as Default")}
              </button>
            )}
            {defaultError && (
              <p role="alert" className="auth-form__error">
                {defaultError}
              </p>
            )}
          </div>
        )}
        <button className="btn-primary" type="button" onClick={startEditing}>
          {t("Edit")}
        </button>
      </div>

      {allCars.length > 1 && (
        <div className="form-field car-profile__switcher">
          <label htmlFor="carProfileSwitcher">{t("Car")}</label>
          <select id="carProfileSwitcher" value={car.id} onChange={handleSwitchCar}>
            {allCars.map((option) => (
              <option key={option.id} value={option.id}>
                {keepOrder([option.year, option.make, option.model].filter(Boolean).join(" "))}
                {option.id === defaultCarId ? t(" (Default)") : ""}
              </option>
            ))}
          </select>
        </div>
      )}

      <div className="profile-specs-card">
        <h2 className="profile-specs-card__title">{t("Vehicle Specifications")}</h2>
        {SPEC_GROUPS.map((group) => {
          // The grade row only applies to a gasoline-type car; for Diesel or Electric it would read "Not set" for
          // something that cannot be set, so it is left out.
          const fields = group.fields.filter((field) => field !== "preferred_fuel_grade" || gradeLabel(car.fuel_type, car.preferred_fuel_grade));
          return (
            <div key={group.title} className="car-profile__group">
              <h3 className="car-profile__group-title">{group.title}</h3>
              <dl className="car-profile__fields">
                {fields.map((field) => {
                  const FieldIcon = FIELD_ICONS[field];
                  const text = specText(field, car);
                  // CAR-72/76: a <dl> row is a <div> holding only its <dt> and <dd> (so every
                  // term/value pair is valid). The icon sits inside the <dt>, hidden from
                  // assistive tech, and CSS places it beside the row.
                  return (
                    <div key={field} className="car-profile__field">
                      <dt>
                        <span className="car-profile__field-icon" aria-hidden="true">
                          <FieldIcon size={20} />
                        </span>
                        {FIELD_LABELS[field]}
                      </dt>
                      <dd className={text === null ? "car-profile__blank" : undefined}>{text ?? t("Not set")}</dd>
                    </div>
                  );
                })}
              </dl>
            </div>
          );
        })}
      </div>

      <section className="profile-danger" aria-labelledby="profileDangerTitle">
        <h2 id="profileDangerTitle" className="profile-danger__title">{t("Danger zone")}</h2>
        {confirmingDelete ? (
          <div className="profile-delete-confirm">
            <p role="alert">
              {t("Delete this car? This also permanently deletes its trips, fuel log entries, maintenance items and their history, expenses, and photos. Your AI Advisor conversations are not deleted, but you can no longer open them in the app. This can't be undone.")}
            </p>
            {deleteError && (
              <p role="alert" className="auth-form__error">
                {deleteError}
              </p>
            )}
            <div className="car-profile__actions">
              {/* Focus starts on the safe choice, which comes first: Yes appears where Delete Car was, so a double click on
                  Delete Car must not reach it. Cancel hands focus back to the Delete Car button. */}
              <button
                className="btn-secondary"
                type="button"
                autoFocus
                onClick={(event) => {
                  const zone = event.currentTarget.closest("section");
                  setDeleteError("");
                  flushSync(() => setConfirmingDelete(false));
                  zone.querySelector("button").focus();
                }}
                disabled={deleting}
              >
                {t("Cancel")}
              </button>
              {/* A mouse click that is the 2nd or later of a quick run (detail > 1) is the tail of a double click on
                  Delete Car, whatever is under the pointer. Keyboard activation has detail 0. */}
              <button
                className="btn-primary"
                type="button"
                onClick={(event) => {
                  if (event.detail > 1) return;
                  handleDelete();
                }}
                disabled={deleting}
              >
                {deleting ? t("Deleting...") : t("Yes, Delete")}
              </button>
            </div>
          </div>
        ) : (
          <>
            {/* What a car delete really removes: the cascades in docs/db_migrations (trips, fuel logs, maintenance items
                and their records and photos, expenses and receipts) and the car's own photo; Advisor chats are kept (SET NULL). */}
            <p className="profile-danger__text">
              {t("Deleting this car permanently removes its trips, fuel log entries, maintenance items and history, expenses and photos. Your AI Advisor conversations are not deleted, but you can no longer open them in the app.")}
            </p>
            <button
              className="profile-delete-trigger"
              type="button"
              onClick={() => setConfirmingDelete(true)}
            >
              {t("Delete Car")}
            </button>
          </>
        )}
      </section>
    </div>
    </PageShell>
  );
}

export default CarProfilePage;
