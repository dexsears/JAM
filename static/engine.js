/* JAM engine. The same grade math as engine.py, ported to JavaScript so JAM can
   run as plain static files with no server. test_parity.py runs this file and
   engine.py on the same generated cases and fails if they disagree, so change
   both files together or neither. */
(function (root, factory) {
  const JAM = factory();
  root.JAM = JAM;
  if (typeof module !== "undefined" && module.exports) module.exports = JAM;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  const EPS = 1e-6;
  const KEY = "jam.data.v1";
  const NSTP = /\bnstp\b|national service training/i;

  // Starter preset from the 2016 handbook. NOT verified for 2026-2027.
  const USEP = {
    name: "USeP Main (handbook preset)",
    source: "USeP Student Handbook 2016",
    verified: false,
    rounding: "whole",
    bands: [[98, "1.00"], [95, "1.25"], [92, "1.50"], [89, "1.75"], [86, "2.00"],
            [83, "2.25"], [80, "2.50"], [77, "2.75"], [75, "3.00"]],
    below_grade: "5.00",
  };

  /* ---------- small helpers ---------- */

  function fnum(v, fallback) {
    if (v === null || v === undefined || v === "") return fallback;
    const n = Number(v);
    return isFinite(n) ? n : fallback;
  }

  // Python's round(): ties go to the even neighbour.
  function pyRound(x, places) {
    places = places || 0;
    if (!isFinite(x)) return x;
    const f = Math.pow(10, places);
    const y = x * f;
    const whole = Math.trunc(y);
    if (Math.abs(y - whole) === 0.5) return (whole % 2 === 0 ? whole : whole + (y > 0 ? 1 : -1)) / f;
    return Math.round(y) / f;
  }

  // Python's "%.2f": fix the decimals, with ties going to the even digit.
  function fixed(x, places) {
    places = places === undefined ? 2 : places;
    const f = Math.pow(10, places);
    const y = x * f;
    const floor = Math.floor(y);
    let n;
    if (y - floor === 0.5) n = floor % 2 === 0 ? floor : floor + 1;
    else n = Math.round(y);
    return (n / f).toFixed(places);
  }

  // Python's "%.10g"-ish: six significant digits, no trailing zeros.
  function gfmt(x) {
    if (!isFinite(x)) return String(x);
    if (x === 0) return "0";
    const exp = Math.floor(Math.log10(Math.abs(x)));
    if (exp < -4 || exp >= 6) {
      const parts = x.toExponential(5).split("e");
      const mantissa = parts[0].replace(/(\.\d*?)0+$/, "$1").replace(/\.$/, "");
      const power = Number(parts[1]);
      const sign = power < 0 ? "-" : "+";
      const digits = String(Math.abs(power));
      return mantissa + "e" + sign + (digits.length < 2 ? "0" + digits : digits);
    }
    return Number(x.toPrecision(6)).toString();
  }

  // Python prints a float without a decimal point as "80.0".
  function floatStr(x) {
    return Number.isInteger(x) ? x.toFixed(1) : String(x);
  }

  function mean(xs) {
    return xs.reduce((a, b) => a + b, 0) / xs.length;
  }

  function stdev(xs) {
    if (xs.length < 2) return 0;
    const m = mean(xs);
    return Math.sqrt(xs.reduce((n, x) => n + (x - m) * (x - m), 0) / (xs.length - 1));
  }

  // Exact decimal -> BigInt at nine decimal places, like Python's Decimal.
  const S = 1000000000n;

  function scaled(v) {
    if (v === null || v === undefined) return null;
    let s = String(v).trim();
    if (s === "" || !isFinite(Number(s))) return null;
    if (/[eE]/.test(s)) s = Number(s).toFixed(9);
    const m = /^([+-]?)(\d*)(?:\.(\d*))?$/.exec(s);
    if (!m) return null;
    const frac = ((m[3] || "") + "000000000").slice(0, 9);
    const b = BigInt(m[2] || "0") * S + BigInt(frac);
    return m[1] === "-" ? -b : b;
  }

  function unscaled(b) {
    return Number(b) / 1e9;
  }

  /* ---------- subject percentages ---------- */

  function buildCategories(catRows, assessRows) {
    const cats = (catRows || []).map((r) => ({
      name: r.name,
      weight: fnum(r.weight, 0),
      method: r.method === "average_percent" ? "average_percent" : "total_points",
      assessments: [],
    }));
    const byName = new Map(cats.map((c) => [c.name, c]));
    const orphans = [];
    for (const r of assessRows || []) {
      const a = { name: r.name, earned: r.earned === undefined ? null : r.earned, max: fnum(r.max, 100) };
      if (byName.has(r.category)) byName.get(r.category).assessments.push(a);
      else orphans.push(a);
    }
    return { cats, orphans };
  }

  function validate(cats) {
    const errors = [];
    const warnings = [];
    const total = cats.reduce((n, c) => n + c.weight, 0);
    if (Math.abs(total - 100) > EPS) errors.push(`Weights total ${floatStr(pyRound(total, 2))}%, not 100%.`);
    const names = cats.map((c) => c.name);
    if (new Set(names).size !== names.length) errors.push("Two categories share the same name.");
    for (const c of cats) {
      for (const a of c.assessments) {
        const graded = a.earned !== null && a.earned !== undefined;
        if (a.max <= 0) errors.push(`${c.name} / ${a.name} has a max score of ${gfmt(a.max)}. It must be above 0.`);
        if (graded && a.earned < 0) errors.push(`${c.name} / ${a.name} has a negative score.`);
        if (graded && a.earned > a.max) warnings.push(`${c.name} / ${a.name} is ${gfmt(a.earned)}/${gfmt(a.max)}, above max. Fine only if it is extra credit.`);
      }
    }
    return [errors, warnings];
  }

  function categoryPercent(c, policy) {
    policy = policy === "zero" ? "zero" : "ignore";
    const counted = [];
    for (const a of c.assessments) {
      const graded = a.earned !== null && a.earned !== undefined;
      const score = graded ? Number(a.earned) : (policy === "zero" ? 0 : null);
      if (score !== null && a.max > 0) counted.push([score, a.max]);
    }
    if (!counted.length) return [null, "no graded work yet"];
    if (c.method === "total_points") {
      const e = counted.reduce((n, x) => n + x[0], 0);
      const p = counted.reduce((n, x) => n + x[1], 0);
      return [e / p * 100, `${gfmt(e)}/${gfmt(p)} total points`];
    }
    const pcts = counted.map(([s, m]) => s / m * 100);
    return [mean(pcts), "average of " + pcts.map((x) => fixed(x) + "%").join(", ")];
  }

  function computeSubject(cats, policy) {
    policy = policy === "zero" ? "zero" : "ignore";
    const [errors, warnings] = validate(cats);
    const rows = [];
    for (const c of cats) {
      const [pct, note] = categoryPercent(c, policy);
      if (pct === null) {
        rows.push({
          name: c.name, weight: c.weight, percentage: null, contribution: null,
          explanation: `${c.name} has ${note}.`,
        });
      } else {
        const pts = pct * c.weight / 100;
        rows.push({
          name: c.name, weight: c.weight, percentage: pct, contribution: pts,
          explanation: `${c.name} is ${fixed(pct)}% × ${gfmt(c.weight)}% = ${fixed(pts)} percentage points (${note})`,
        });
      }
    }
    const counted = rows.reduce((n, r) => n + (r.percentage === null ? 0 : r.weight), 0);
    let percentage = null;
    if (counted > EPS) {
      percentage = rows.reduce((n, r) => n + (r.contribution || 0), 0) / counted * 100;
      if (counted < 100 - EPS) {
        warnings.push(`Only ${gfmt(counted)}% of the total weight has graded work. This is your standing so far, not a final grade.`);
      }
    }
    return { percentage, rows, weight_counted: counted, errors, warnings };
  }

  /* ---------- grades ---------- */

  function convertToGrade(pct, scale) {
    const used = scale.rounding === "whole" ? Math.floor(pct + 0.5) : pct;
    const bands = scale.bands.slice().sort((a, b) => b[0] - a[0]);
    for (const [low, grade] of bands) if (used + EPS >= low) return [grade, used, null];
    if (scale.below_grade !== null && scale.below_grade !== undefined) return [scale.below_grade, used, null];
    return [null, used, `${used}% falls outside every band in ${scale.name}.`];
  }

  function minPercentForGrade(grade, scale) {
    for (const [low, g] of scale.bands) {
      if (g === grade) return scale.rounding === "whole" ? low - 0.5 : Number(low);
    }
    return null;
  }

  function nextGradeStep(pct, scale) {
    const used = scale.rounding === "whole" ? Math.floor(pct + 0.5) : pct;
    const above = scale.bands.filter(([low]) => low > used + EPS);
    if (!above.length) return null;
    const [low, grade] = above.reduce((best, cur) => (cur[0] < best[0] ? cur : best));
    return [grade, (scale.rounding === "whole" ? low - 0.5 : low) - pct];
  }

  function scoreStats(percents) {
    if (!percents || !percents.length) return null;
    return {
      count: percents.length, mean: mean(percents), stdev: stdev(percents),
      lowest: Math.min.apply(null, percents), highest: Math.max.apply(null, percents),
    };
  }

  function projectPercentage(cats, catIndex, maxScore, score, policy) {
    const trial = cats.map((c, i) => ({
      name: c.name, weight: c.weight, method: c.method,
      assessments: i === catIndex ? c.assessments.concat([{ name: "planned", earned: score, max: maxScore }]) : c.assessments,
    }));
    const res = computeSubject(trial, policy);
    return res.percentage || 0;
  }

  function neededScore(cats, catIndex, maxScore, target, policy) {
    const f0 = projectPercentage(cats, catIndex, maxScore, 0, policy);
    const f1 = projectPercentage(cats, catIndex, maxScore, maxScore, policy);
    if (Math.abs(f1 - f0) < EPS) return ["no_effect", null, null];
    const x = maxScore * (target - f0) / (f1 - f0);
    if (x <= EPS) return ["already_secured", 0, 0];
    const status = x > maxScore + EPS ? "impossible" : "needed";
    return [status, pyRound(x, 2), pyRound(x / maxScore * 100, 2)];
  }

  /* ---------- units and semester GWA ---------- */

  function totalUnits(lecture, lab) {
    const a = scaled(lecture) || 0n;
    const b = scaled(lab) || 0n;
    return unscaled(a + b);
  }

  function computeGwa(rows) {
    const out = [];
    let points = 0n, unitsIn = 0n, enrolled = 0n;
    let eligible = 0, counted = 0, pending = 0;
    for (const r of rows || []) {
      const units = (scaled(r.lecture_units) || 0n) + (scaled(r.lab_units) || 0n);
      enrolled += units;
      const row = {
        name: r.name, lecture_units: r.lecture_units, lab_units: r.lab_units,
        units: unscaled(units), grade: r.grade === undefined ? null : r.grade,
        final: !!r.final, nstp: !!r.nstp, status: "excluded", contribution: null, reason: null,
      };
      if (row.nstp) {
        row.reason = "NSTP is not counted in the GWA.";
      } else if (units === 0n) {
        row.reason = "It has 0 units, so it adds no weight.";
      } else {
        eligible++;
        const g = scaled(r.grade);
        if (g === null) {
          pending++;
          row.status = "missing";
          row.reason = r.note || "No grade yet.";
        } else {
          counted++;
          const contribution = g * units;
          points += contribution;
          unitsIn += units;
          row.status = "counted";
          row.contribution = Number(contribution) / 1e18;   // grade × units, both scaled by 1e9
          if (!row.final) {
            pending++;
            row.reason = r.note || "Not marked final yet.";
          }
        }
      }
      out.push(row);
    }
    const res = {
      status: "none", gwa: null, exact: null, grade_points: Number(points) / 1e18,
      units_counted: unscaled(unitsIn), enrolled_units: unscaled(enrolled),
      counted, eligible, rows: out,
    };
    if (unitsIn > 0n) {
      res.exact = Number(points) / Number(unitsIn) / 1e9;
      // Round half up to two decimals, the way Decimal.quantize does in engine.py.
      const top = points * 100n;
      const bottom = unitsIn * S;
      let cents = top / bottom;
      if ((top % bottom) * 2n >= bottom) cents += 1n;
      res.gwa = (cents / 100n).toString() + "." + String(cents % 100n).padStart(2, "0");
      res.status = pending ? "provisional" : "final";
    }
    return res;
  }

  /* ---------- saved data ---------- */

  function tidy(x) {
    return Number.isInteger(x) ? x : pyRound(x, 2);
  }

  function unitsOf(v) {
    const n = fnum(v, NaN);
    return isFinite(n) && n >= 0 ? n : null;
  }

  function normalizeSubject(s) {
    let lecture = unitsOf(s.lecture_units);
    let lab = unitsOf(s.lab_units);
    if (lecture === null && lab === null) {
      lecture = unitsOf(s.units);
      lab = 0;
      if (lecture === null) lecture = 3;
    }
    lecture = lecture || 0;
    lab = lab || 0;
    s.lecture_units = tidy(lecture);
    s.lab_units = tidy(lab);
    s.units = tidy(lecture + lab);
    if (s.nstp === undefined) s.nstp = NSTP.test(String(s.name === undefined ? "" : s.name));
    s.nstp = !!s.nstp;
    s.finalized = !!s.finalized;
    if (!Array.isArray(s.categories)) s.categories = [];
    if (!Array.isArray(s.assessments)) s.assessments = [];
    return s;
  }

  function newSubject(name, lectureUnits, labUnits) {
    return normalizeSubject({
      name,
      lecture_units: lectureUnits === undefined ? 3 : lectureUnits,
      lab_units: labUnits === undefined ? 0 : labUnits,
      categories: [
        { name: "Quizzes", weight: 20, method: "total_points" },
        { name: "Activities", weight: 20, method: "average_percent" },
        { name: "Midterm", weight: 30, method: "total_points" },
        { name: "Finals", weight: 30, method: "total_points" },
      ],
      assessments: [],
    });
  }

  function sanitize(data) {
    const d = data && typeof data === "object" ? data : {};
    d.rounding = d.rounding === "exact" ? "exact" : "whole";
    d.policy = d.policy === "zero" ? "zero" : "ignore";
    d.subjects = Array.isArray(d.subjects) ? d.subjects.filter((s) => s && typeof s === "object") : [];
    for (const s of d.subjects) {
      s.name = String(s.name === undefined || s.name === null ? "" : s.name).trim() || "Untitled";
      normalizeSubject(s);
      for (const c of s.categories) {
        if (!c || typeof c !== "object") continue;
        c.name = String(c.name === undefined || c.name === null ? "" : c.name).trim() || "Category";
        c.weight = fnum(c.weight, 0);
        c.method = c.method === "average_percent" ? "average_percent" : "total_points";
      }
      s.categories = s.categories.filter((c) => c && typeof c === "object");
      for (const a of s.assessments) {
        if (!a || typeof a !== "object") continue;
        a.name = String(a.name === undefined || a.name === null ? "" : a.name);
        a.earned = a.earned === null || a.earned === undefined || a.earned === "" ? null : fnum(a.earned, null);
        a.max = fnum(a.max, 100);
      }
      s.assessments = s.assessments.filter((a) => a && typeof a === "object");
    }
    return d;
  }

  function box(storage) {
    if (storage) return storage;
    return typeof localStorage !== "undefined" ? localStorage : null;
  }

  function load(storage) {
    const store = box(storage);
    let raw = null;
    try { raw = store ? store.getItem(KEY) : null; } catch (e) { raw = null; }
    if (!raw) return { rounding: "whole", policy: "ignore", subjects: [] };
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (e) {
      throw new Error("Your saved grades could not be read. Import a backup from Your data, or add a subject to start again.");
    }
    return sanitize(parsed);
  }

  function save(data, storage) {
    const store = box(storage);
    if (!store) throw new Error("This browser has nowhere to save your grades.");
    const clean = sanitize(JSON.parse(JSON.stringify(data)));
    store.setItem(KEY, JSON.stringify(clean));
    return clean;
  }

  // Wipe this browser's saved grades and hand back a blank slate.
  function clear(storage) {
    const store = box(storage);
    if (store) { try { store.removeItem(KEY); } catch (e) { /* nothing saved */ } }
    return { rounding: "whole", policy: "ignore", subjects: [] };
  }

  /* ---------- what the screens ask for ---------- */

  function scaleFor(data) {
    const rounding = data && data.rounding === "exact" ? "exact" : "whole";
    return {
      name: USEP.name, source: USEP.source, verified: USEP.verified, rounding,
      bands: USEP.bands, below_grade: USEP.below_grade,
    };
  }

  function evaluate(sub, data) {
    const scale = scaleFor(data);
    const built = buildCategories(sub.categories || [], sub.assessments || []);
    const res = computeSubject(built.cats, data.policy);
    const out = {
      percentage: res.percentage, rows: res.rows, weight_counted: res.weight_counted,
      errors: res.errors, warnings: res.warnings,
      orphans: built.orphans.length, grade: null, used: null, warning: null, next: null,
    };
    const pct = res.percentage;
    if (pct !== null) {
      const converted = convertToGrade(pct, scale);
      out.grade = converted[0];
      out.used = converted[1];
      out.warning = converted[2];
      const step = nextGradeStep(pct, scale);
      if (step) out.next = { grade: step[0], points: Math.max(step[1], 0) };
    }
    const percents = [];
    for (const c of built.cats) {
      for (const a of c.assessments) {
        if (a.earned !== null && a.earned !== undefined && a.max > 0) {
          percents.push(Number(a.earned) / a.max * 100);
        }
      }
    }
    out.stats = scoreStats(percents);
    return out;
  }

  function gwaRow(sub, r) {
    let grade = r.grade;
    let final = !!sub.finalized;
    let note = null;
    if (r.errors.length) {
      grade = null; final = false; note = "Setup problem. Fix the weights first.";
    } else if (grade !== null && final && r.weight_counted < 100 - EPS) {
      final = false; note = "Marked final, but some categories have no scores yet.";
    }
    return {
      name: sub.name, lecture_units: sub.lecture_units, lab_units: sub.lab_units,
      grade, final, nstp: sub.nstp, note,
    };
  }

  function overview(data) {
    data = sanitize(JSON.parse(JSON.stringify(data)));
    const rows = [];
    const gwaRows = [];
    for (const sub of data.subjects) {
      const r = evaluate(sub, data);
      rows.push({
        name: sub.name, units: sub.units, pct: r.percentage, grade: r.grade,
        lecture_units: sub.lecture_units, lab_units: sub.lab_units,
        total_units: sub.units, nstp: sub.nstp, finalized: sub.finalized,
        errors: r.errors.length, error: r.errors.length ? r.errors[0] : null,
        assessments: sub.assessments.length,
        ungraded: sub.assessments.filter((a) => a.earned === null).length,
        weight_counted: r.weight_counted,
      });
      gwaRows.push(gwaRow(sub, r));
    }
    return { rows, total: rows.length, semester: computeGwa(gwaRows) };
  }

  function plannerSetup(b, data) {
    let sub, cats, idx, maxScore;
    try {
      sub = data.subjects[parseInt(b.subject, 10)];
      if (!sub) throw new Error("no subject");
      const rows = sub.assessments.slice();
      let catName = null;
      maxScore = fnum(b.max, 100);
      if (b.assessment !== undefined && b.assessment !== null) {
        const picked = rows.splice(parseInt(b.assessment, 10), 1)[0];
        if (!picked) throw new Error("no assessment");
        catName = picked.category;
        maxScore = fnum(picked.max, 100);
      }
      cats = buildCategories(sub.categories, rows).cats;
      if (!cats.length) return { error: "Add a category first." };
      if (catName !== null) {
        idx = cats.findIndex((c) => c.name === catName);
        if (idx < 0) return { error: "That assessment's category no longer exists." };
      } else {
        idx = parseInt(b.cat, 10);
        if (!cats[idx]) return { error: "That request does not match your subjects." };
      }
    } catch (e) {
      return { error: "That request does not match your subjects." };
    }
    if (!(maxScore > 0)) return { error: "The max score must be above 0." };
    if (computeSubject(cats, data.policy).errors.length) return { error: "Fix the problems in Subjects first." };
    return { cats, idx, maxScore };
  }

  function target(data, b) {
    const setup = plannerSetup(b, data);
    if (setup.error) return { error: setup.error };
    const scale = scaleFor(data);
    const goal = b.mode === "grade" ? minPercentForGrade(b.grade, scale) : fnum(b.percent, 90);
    if (goal === null || goal === undefined) return { error: "That grade is not in the grading scale." };
    const answer = neededScore(setup.cats, setup.idx, setup.maxScore, goal, data.policy);
    return { status: answer[0], score: answer[1], pct: answer[2], target: goal };
  }

  function whatif(data, b) {
    const setup = plannerSetup(b, data);
    if (setup.error) return { error: setup.error };
    const pct = projectPercentage(setup.cats, setup.idx, setup.maxScore, fnum(b.score, 0), data.policy);
    const converted = convertToGrade(pct, scaleFor(data));
    return {
      percentage: pct, current: computeSubject(setup.cats, data.policy).percentage,
      grade: converted[0], warning: converted[2],
    };
  }

  return {
    USEP, scaleFor, fixed,
    buildCategories, computeSubject,
    convertToGrade, minPercentForGrade, nextGradeStep, scoreStats,
    projectPercentage, neededScore, totalUnits, computeGwa,
    newSubject, sanitize, load, save,
    clear,
    evaluate, overview, target, whatif,
  };
});
