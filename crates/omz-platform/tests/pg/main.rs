//! Integration tests against PostgreSQL; each test makes its own database next to `OMZ_TEST_DATABASE_URL`
//! and skips when it is not set.

#[cfg(test)]
mod apis;
#[cfg(test)]
mod harness;
#[cfg(test)]
mod layout;
#[cfg(test)]
mod plugins;
