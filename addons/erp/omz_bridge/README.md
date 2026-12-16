# OMZ Bridge

A Frappe app installed on the ERPNext site that Omegastar Zero runs for its ERP module. It is licensed under the GNU General Public License version 3 (see `LICENSE`), like ERPNext, and ships as source inside the ERP image. The Omegastar Zero server talks to it only over HTTP and `bench`.

- `sso.sync_roles` runs at every sign-in through Omegastar Zero and sets the person's ERPNext roles from the `omz_roles` claim through the role map in the site config (`omz_role_map`). A person with no mapped role is refused.
- `api.provision`, `api.revoke`, `api.set_enabled` and `api.users` are for the Omegastar Zero service account only. They create people's users, sync their roles and issue each person their own API key. They refuse to act for administrators.
- `setup.configure` completes the setup wizard, writes `host_name` and the role map, adds the "Omegastar Zero" sign-in button, the service account and the webhooks.
