app_name = "omz_bridge"
app_title = "OMZ Bridge"
app_publisher = "Omegastar Zero"
app_description = "Sign-in through Omegastar Zero, role sync and per-person API keys"
app_license = "GPL-3.0-only"

on_social_login = "omz_bridge.sso.sync_roles"
after_install = "omz_bridge.setup.after_install"
