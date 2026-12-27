import { apiFetch } from "./api.js";

const AUTH_STORAGE_KEY = "tomato_auth";

const $ = (id) => document.getElementById(id);

function showAlert(message, isSuccess = false) {
  const el = $("authAlert");
  el.textContent = message;
  el.hidden = false;
  el.className = isSuccess ? "auth-alert success" : "auth-alert";
}

function clearAlert() {
  $("authAlert").hidden = true;
}

function setMode(mode) {
  clearAlert();
  document.querySelectorAll(".auth-tab").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.mode === mode);
  });
  $("signinForm").hidden = mode !== "signin";
  $("signupForm").hidden = mode !== "signup";
}

function saveSession(data) {
  localStorage.setItem(
    AUTH_STORAGE_KEY,
    JSON.stringify({
      token: data.token,
      user: data.user,
      savedAt: Date.now(),
    }),
  );
}

document.querySelectorAll(".auth-tab").forEach((btn) => {
  btn.addEventListener("click", () => setMode(btn.dataset.mode));
});

$("signupRole").addEventListener("change", () => {
  $("riderCapacityWrap").hidden = $("signupRole").value !== "rider";
});

$("signinForm").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  clearAlert();
  const btn = $("btnSignin");
  btn.disabled = true;
  try {
    const res = await apiFetch("/api/auth/signin", {
      method: "POST",
      body: {
        email: $("signinEmail").value.trim(),
        password: $("signinPassword").value,
      },
    });
    saveSession(res.data);
    showAlert(`Signed in as ${res.data.user.name} (${res.data.user.role}). Redirecting...`, true);
    setTimeout(() => {
      window.location.href = "/ui";
    }, 600);
  } catch (err) {
    showAlert(err.message);
  } finally {
    btn.disabled = false;
  }
});

$("signupForm").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  clearAlert();
  const btn = $("btnSignup");
  btn.disabled = true;
  try {
    const role = $("signupRole").value;
    const body = {
      name: $("signupName").value.trim(),
      email: $("signupEmail").value.trim(),
      password: $("signupPassword").value,
      role,
    };
    if (role === "rider") {
      body.capacity = Number($("signupCapacity").value) || 2;
    }

    const res = await apiFetch("/api/auth/signup", {
      method: "POST",
      body,
    });
    saveSession(res.data);
    showAlert(`Account created! Welcome ${res.data.user.name} (${res.data.user.role}). Redirecting...`, true);
    setTimeout(() => {
      window.location.href = "/ui";
    }, 600);
  } catch (err) {
    showAlert(err.message);
  } finally {
    btn.disabled = false;
  }
});

// Auto-select tab when visiting /signup directly.
if (window.location.pathname === "/signup") {
  setMode("signup");
} else {
  setMode("signin");
}
