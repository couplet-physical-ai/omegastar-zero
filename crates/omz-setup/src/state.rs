//! The setup progress object served by `GET /api/setup/state` and `GET /api/setup/events`.

use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

/// One unit of setup work, in the order the steps run.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum StepId {
    Images,
    Database,
    Keycloak,
    Vaultwarden,
    Zulip,
    Identity,
    Passwords,
    Chat,
    Domain,
    Sso,
    Admin,
}

impl StepId {
    pub const ALL: [Self; 11] = [
        Self::Images,
        Self::Database,
        Self::Keycloak,
        Self::Vaultwarden,
        Self::Zulip,
        Self::Identity,
        Self::Passwords,
        Self::Chat,
        Self::Domain,
        Self::Sso,
        Self::Admin,
    ];

    pub fn label(self) -> &'static str {
        match self {
            Self::Images => "Download service images",
            Self::Database => "Connect the database",
            Self::Keycloak => "Start Keycloak",
            Self::Vaultwarden => "Start Vaultwarden",
            Self::Zulip => "Start Zulip",
            Self::Identity => "Set up sign-in",
            Self::Passwords => "Set up Passwords",
            Self::Chat => "Set up Chat",
            Self::Domain => "Choose a domain",
            Self::Sso => "Set up single sign-on",
            Self::Admin => "Create the first admin",
        }
    }

    pub fn phase(self) -> Phase {
        match self {
            Self::Images => Phase::Images,
            Self::Database => Phase::Database,
            Self::Keycloak | Self::Vaultwarden | Self::Zulip => Phase::Services,
            Self::Identity | Self::Passwords | Self::Chat => Phase::Bootstrap,
            Self::Domain => Phase::Domain,
            Self::Sso => Phase::Sso,
            Self::Admin => Phase::Admin,
        }
    }

    /// The input a person gives for this step, if it waits for one.
    fn need(self) -> Option<Need> {
        match self {
            Self::Database => Some(Need::Database),
            Self::Domain => Some(Need::Domain),
            Self::Sso => Some(Need::Sso),
            Self::Admin => Some(Need::Admin),
            Self::Images
            | Self::Keycloak
            | Self::Vaultwarden
            | Self::Zulip
            | Self::Identity
            | Self::Passwords
            | Self::Chat => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum Phase {
    Images,
    Database,
    Services,
    Bootstrap,
    Domain,
    Sso,
    Admin,
    Done,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum Status {
    Pending,
    Running,
    Done,
    Failed,
}

impl Status {
    /// Whether the step may start: it has not run yet, or its last run failed.
    pub fn startable(self) -> bool {
        matches!(self, Self::Pending | Self::Failed)
    }
}

/// An input the server waits for.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum Need {
    Database,
    Domain,
    Sso,
    Admin,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct Step {
    pub id: StepId,
    pub label: String,
    pub status: Status,
    /// 0 to 100.
    pub progress: u8,
    pub detail: String,
}

impl Step {
    pub fn new(id: StepId) -> Self {
        Self {
            id,
            label: id.label().to_owned(),
            status: Status::Pending,
            progress: 0,
            detail: String::new(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct SetupState {
    pub phase: Phase,
    pub steps: Vec<Step>,
    pub needs: Option<Need>,
    pub done: bool,
    /// Only in answers to requests that carry the setup token.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pairing_code: Option<String>,
}

impl SetupState {
    /// Derives `phase`, `needs` and `done` from `steps`.
    pub fn from_steps(steps: Vec<Step>) -> Self {
        let status = |id: StepId| {
            steps
                .iter()
                .find(|step| step.id == id)
                .map_or(Status::Pending, |step| step.status)
        };
        let phase = steps
            .iter()
            .find(|step| step.status != Status::Done)
            .map_or(Phase::Done, |step| step.id.phase());
        let services_ready = StepId::ALL
            .iter()
            .filter(|id| matches!(id.phase(), Phase::Services | Phase::Bootstrap))
            .all(|id| status(*id) == Status::Done);
        let next_input = StepId::ALL
            .into_iter()
            .filter(|id| id.need().is_some() && status(*id) != Status::Done)
            .find(|id| *id == StepId::Database || services_ready);
        let needs = next_input
            .filter(|id| status(*id).startable())
            .and_then(StepId::need);
        Self {
            phase,
            needs,
            done: status(StepId::Admin) == Status::Done,
            steps,
            pairing_code: None,
        }
    }

    pub fn step(&self, id: StepId) -> Option<&Step> {
        self.steps.iter().find(|step| step.id == id)
    }

    pub fn status(&self, id: StepId) -> Status {
        self.step(id).map_or(Status::Pending, |step| step.status)
    }
}

#[cfg(test)]
mod tests {
    use super::{Need, Phase, SetupState, Status, Step, StepId};

    fn steps(done: &[StepId], other: &[(StepId, Status)]) -> Vec<Step> {
        StepId::ALL
            .iter()
            .map(|id| {
                let mut step = Step::new(*id);
                if done.contains(id) {
                    step.status = Status::Done;
                }
                if let Some((_, status)) = other.iter().find(|(o, _)| o == id) {
                    step.status = *status;
                }
                step
            })
            .collect()
    }

    const SERVICES: [StepId; 6] = [
        StepId::Keycloak,
        StepId::Vaultwarden,
        StepId::Zulip,
        StepId::Identity,
        StepId::Passwords,
        StepId::Chat,
    ];

    #[test]
    fn a_fresh_server_asks_for_the_database_while_images_download() {
        let state =
            SetupState::from_steps(steps(&[], &[(StepId::Images, Status::Running)]));
        assert_eq!(state.phase, Phase::Images);
        assert_eq!(state.needs, Some(Need::Database));
        assert!(!state.done);
    }

    #[test]
    fn a_failed_database_step_asks_again() {
        let state = SetupState::from_steps(steps(
            &[StepId::Images],
            &[(StepId::Database, Status::Failed)],
        ));
        assert_eq!(state.phase, Phase::Database);
        assert_eq!(state.needs, Some(Need::Database));
    }

    #[test]
    fn nothing_is_asked_while_services_start() {
        let state = SetupState::from_steps(steps(
            &[StepId::Images, StepId::Database, StepId::Keycloak],
            &[(StepId::Zulip, Status::Running)],
        ));
        assert_eq!(state.phase, Phase::Services);
        assert_eq!(state.needs, None);
        let one_left = steps(
            &[
                &[StepId::Images, StepId::Database][..],
                &SERVICES[..5],
            ]
            .concat(),
            &[],
        );
        assert_eq!(SetupState::from_steps(one_left).needs, None);
    }

    #[test]
    fn inputs_are_asked_in_order_once_services_are_ready() {
        let base = [&[StepId::Images, StepId::Database][..], &SERVICES[..]].concat();
        let cases = [
            (vec![], Some(Need::Domain), Phase::Domain),
            (vec![StepId::Domain], Some(Need::Sso), Phase::Sso),
            (vec![StepId::Domain, StepId::Sso], Some(Need::Admin), Phase::Admin),
            (
                vec![StepId::Domain, StepId::Sso, StepId::Admin],
                None,
                Phase::Done,
            ),
        ];
        for (extra, needs, phase) in cases {
            let done = [&base[..], &extra[..]].concat();
            let state = SetupState::from_steps(steps(&done, &[]));
            assert_eq!(state.needs, needs, "{extra:?}");
            assert_eq!(state.phase, phase, "{extra:?}");
            assert_eq!(state.done, extra.contains(&StepId::Admin), "{extra:?}");
        }
        let running = SetupState::from_steps(steps(&base, &[(StepId::Domain, Status::Running)]));
        assert_eq!(running.needs, None);
    }

    #[test]
    fn wire_shape_matches_the_contract() {
        let mut state = SetupState::from_steps(vec![Step::new(StepId::Images)]);
        let json = serde_json::to_value(&state).unwrap();
        assert_eq!(
            json,
            serde_json::json!({
                "phase": "images",
                "steps": [{"id": "images", "label": "Download service images",
                           "status": "pending", "progress": 0, "detail": ""}],
                "needs": "database",
                "done": false
            })
        );
        state.pairing_code = Some("OMZ1-x".into());
        let json = serde_json::to_value(&state).unwrap();
        assert_eq!(json["pairing_code"], "OMZ1-x");
        let back: SetupState = serde_json::from_value(json).unwrap();
        assert_eq!(back, state);
    }

    #[test]
    fn only_pending_and_failed_steps_may_start() {
        assert!(Status::Pending.startable());
        assert!(Status::Failed.startable());
        assert!(!Status::Running.startable());
        assert!(!Status::Done.startable());
    }
}
