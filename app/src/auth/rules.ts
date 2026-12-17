// The sign-in forms' field rules. The server stays the source of truth.
// - `login` and `change_temporary` in `crates/omz-identity/src/http.rs`:
//   the email is trimmed, and a wrong pair is 401 `invalid_credentials`.
// - `check_new_password` in `crates/omz-identity/src/credentials.rs`:
//   a new password is not blank, else 400 `invalid_password`.
// A new password needs at least 8 characters, like the setup wizard's admin password
// (`check_admin` in `crates/omz-setup/src/api.rs`).
import type { FormRules } from "../ui";

export const MIN_NEW_PASSWORD = 8;

export interface SignInValues {
  email: string;
  password: string;
}

export interface NewPasswordValues {
  newPassword: string;
  confirmPassword: string;
}

export const signInRules: FormRules<SignInValues> = {
  email: { label: "Email", required: true },
  password: { label: "Password", required: true },
};

export const newPasswordRules: FormRules<NewPasswordValues> = {
  newPassword: { label: "New password", required: true, minLength: MIN_NEW_PASSWORD },
  confirmPassword: {
    label: "Confirm new password",
    required: true,
    check: (value, values) => (value !== values.newPassword ? "The passwords do not match." : null),
  },
};

/** A wrong email or password shows on the password; anything else, such as `account_not_ready`, above the form. */
export const signInServerCodes = { invalid_credentials: "password" } as const;
export const newPasswordServerFields = { new_password: "newPassword" } as const;
export const newPasswordServerCodes = { invalid_password: "newPassword" } as const;
