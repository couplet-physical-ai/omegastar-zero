//! Whether a `Deployment`'s rollout has finished: its newest pod generation alone is ready, and the Service
//! sends only to it. Until then a health check through the Service may still reach the pod being replaced.

use std::collections::BTreeMap;

use serde::Deserialize;

/// The annotation the Deployment and its `ReplicaSets` carry their revision in.
const REVISION: &str = "deployment.kubernetes.io/revision";
/// The label tying a pod to the `ReplicaSet`, and so the pod template, it came from.
const TEMPLATE_HASH: &str = "pod-template-hash";

/// Where a rollout stands.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Rollout {
    /// The new pods are the only ones left, they are ready, and the Service sends to them alone.
    /// `pod` names one of them.
    Done { pod: String },
    /// Not yet, and why.
    Waiting(String),
}

/// The `items` of a `kubectl get … -o json` list.
#[derive(Debug, Deserialize)]
pub(crate) struct List<T> {
    #[serde(default = "Vec::new")]
    pub(crate) items: Vec<T>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub(crate) struct Meta {
    name: String,
    generation: Option<i64>,
    annotations: BTreeMap<String, String>,
    labels: BTreeMap<String, String>,
    deletion_timestamp: Option<String>,
}

/// The parts of a Deployment its rollout is read from.
#[derive(Debug, Default, Deserialize)]
#[serde(default)]
pub(crate) struct Deployment {
    metadata: Meta,
    spec: DeploymentSpec,
    status: DeploymentStatus,
}

#[derive(Debug, Default, Deserialize)]
#[serde(default)]
struct DeploymentSpec {
    replicas: Option<u32>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct DeploymentStatus {
    observed_generation: Option<i64>,
    replicas: Option<u32>,
    updated_replicas: Option<u32>,
    ready_replicas: Option<u32>,
    available_replicas: Option<u32>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(default)]
pub(crate) struct ReplicaSet {
    metadata: Meta,
}

#[derive(Debug, Default, Deserialize)]
#[serde(default)]
pub(crate) struct Pod {
    metadata: Meta,
    status: PodStatus,
}

#[derive(Debug, Default, Deserialize)]
#[serde(default)]
struct PodStatus {
    phase: String,
    conditions: Vec<Condition>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(default)]
struct Condition {
    #[serde(rename = "type")]
    kind: String,
    status: String,
}

impl Pod {
    /// A pod that finished or was evicted runs nothing and no Service sends to it.
    fn ended(&self) -> bool {
        matches!(self.status.phase.as_str(), "Succeeded" | "Failed")
    }

    fn ready(&self) -> bool {
        self.status
            .conditions
            .iter()
            .any(|condition| condition.kind == "Ready" && condition.status == "True")
    }
}

#[derive(Debug, Default, Deserialize)]
#[serde(default)]
pub(crate) struct EndpointSlice {
    endpoints: Vec<SliceEndpoint>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct SliceEndpoint {
    conditions: EndpointConditions,
    target_ref: Option<TargetRef>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(default)]
struct EndpointConditions {
    ready: Option<bool>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(default)]
struct TargetRef {
    kind: String,
    name: String,
}

fn waiting(why: impl Into<String>) -> Rollout {
    Rollout::Waiting(why.into())
}

/// Where the rollout of `deployment` stands, from its `ReplicaSets`, its pods and, when it has a Service,
/// that Service's endpoint slices (`None` when it has none or they cannot be read).
pub(crate) fn state(
    deployment: Option<&Deployment>,
    sets: &[ReplicaSet],
    pods: &[Pod],
    slices: Option<&[EndpointSlice]>,
) -> Rollout {
    let Some(deployment) = deployment else {
        return waiting("the Deployment does not exist");
    };
    if let Some(why) = controller_waits(deployment) {
        return waiting(why);
    }
    let new = match new_pods(deployment, sets, pods) {
        Ok(new) => new,
        Err(why) => return waiting(why),
    };
    if let Some(why) = slices.and_then(|slices| service_waits(slices, &new)) {
        return waiting(why);
    }
    new.first().map_or_else(
        || waiting("no pod of the new revision runs yet"),
        |pod| Rollout::Done {
            pod: (*pod).to_owned(),
        },
    )
}

/// Why the Deployment's own status says the rollout is not over, if it does.
fn controller_waits(deployment: &Deployment) -> Option<String> {
    let want = deployment.spec.replicas.unwrap_or(1);
    if want == 0 {
        return Some("the Deployment is scaled to zero".to_owned());
    }
    let generation = deployment.metadata.generation.unwrap_or(0);
    if deployment.status.observed_generation.unwrap_or(0) < generation {
        return Some(format!(
            "the Deployment controller has not seen generation {generation} yet"
        ));
    }
    let status = &deployment.status;
    let counts = [
        ("updated", status.updated_replicas),
        ("ready", status.ready_replicas),
        ("available", status.available_replicas),
    ];
    if let Some((what, count)) = counts
        .into_iter()
        .map(|(what, count)| (what, count.unwrap_or(0)))
        .find(|(_, count)| *count != want)
    {
        return Some(format!("{count} of {want} pods {what}"));
    }
    let total = status.replicas.unwrap_or(0);
    (total != want).then(|| format!("{total} pods for {want}: an old one is still there"))
}

/// The names of the ready pods of the Deployment's current revision, or why other pods are still around.
fn new_pods<'a>(
    deployment: &Deployment,
    sets: &[ReplicaSet],
    pods: &'a [Pod],
) -> Result<Vec<&'a str>, String> {
    let revision = deployment
        .metadata
        .annotations
        .get(REVISION)
        .ok_or("the Deployment has no revision yet")?;
    let hash = sets
        .iter()
        .find(|set| set.metadata.annotations.get(REVISION) == Some(revision))
        .and_then(|set| set.metadata.labels.get(TEMPLATE_HASH))
        .ok_or_else(|| format!("no ReplicaSet for revision {revision} yet"))?;
    let mut new = Vec::new();
    for pod in pods.iter().filter(|pod| !pod.ended()) {
        let name = &pod.metadata.name;
        if pod.metadata.deletion_timestamp.is_some() {
            return Err(format!("pod {name} is terminating"));
        }
        if pod.metadata.labels.get(TEMPLATE_HASH) != Some(hash) {
            return Err(format!("old pod {name} is still there"));
        }
        if !pod.ready() {
            return Err(format!("pod {name} is not ready"));
        }
        new.push(name.as_str());
    }
    if new.is_empty() {
        return Err("no pod of the new revision runs yet".to_owned());
    }
    let want = deployment.spec.replicas.unwrap_or(1);
    if u32::try_from(new.len()).ok() != Some(want) {
        return Err(format!("{} of {want} new pods ready", new.len()));
    }
    Ok(new)
}

/// Why the Service may still send a request to a pod other than `new`, if it may.
fn service_waits(slices: &[EndpointSlice], new: &[&str]) -> Option<String> {
    let mut serving = false;
    let targets = slices
        .iter()
        .flat_map(|slice| &slice.endpoints)
        .filter_map(|endpoint| {
            let target = endpoint.target_ref.as_ref()?;
            (target.kind == "Pod").then_some((target.name.as_str(), endpoint.conditions.ready))
        });
    for (name, ready) in targets {
        if !new.contains(&name) {
            return Some(format!("the Service still sends to old pod {name}"));
        }
        serving |= ready != Some(false);
    }
    let first = new.first()?;
    (!serving).then(|| format!("the Service does not send to pod {first} yet"))
}

#[cfg(test)]
mod tests {
    use serde::de::DeserializeOwned;
    use serde_json::{Value, json};

    use super::{Deployment, EndpointSlice, Pod, ReplicaSet, Rollout, state};

    /// How a test pod is doing.
    #[derive(Clone, Copy)]
    enum Phase {
        Ready,
        Starting,
        Terminating,
        Evicted,
    }

    fn read<T: DeserializeOwned>(value: Value) -> T {
        serde_json::from_value(value).unwrap()
    }

    /// A Deployment at generation 2 and revision 2 whose controller has seen generation `observed`, with these
    /// counts of pods in all, updated, ready and available.
    fn deployment(observed: i64, counts: [u32; 4]) -> Deployment {
        let [replicas, updated, ready, available] = counts;
        read(json!({
            "metadata": {"name": "omz-chat", "generation": 2,
                "annotations": {"deployment.kubernetes.io/revision": "2"}},
            "spec": {"replicas": 1},
            "status": {"observedGeneration": observed, "replicas": replicas, "updatedReplicas": updated,
                "readyReplicas": ready, "availableReplicas": available},
        }))
    }

    fn done() -> Deployment {
        deployment(2, [1, 1, 1, 1])
    }

    fn sets() -> Vec<ReplicaSet> {
        vec![
            read(json!({"metadata": {"name": "omz-chat-old",
                "annotations": {"deployment.kubernetes.io/revision": "1"},
                "labels": {"pod-template-hash": "old"}}})),
            read(json!({"metadata": {"name": "omz-chat-new",
                "annotations": {"deployment.kubernetes.io/revision": "2"},
                "labels": {"pod-template-hash": "new"}}})),
        ]
    }

    fn pod(name: &str, hash: &str, phase: Phase) -> Pod {
        let mut metadata = json!({"name": name, "labels": {"pod-template-hash": hash}});
        if matches!(phase, Phase::Terminating) {
            metadata["deletionTimestamp"] = json!("2026-12-16T20:00:00Z");
        }
        let ready = if matches!(phase, Phase::Ready | Phase::Terminating) {
            "True"
        } else {
            "False"
        };
        let state = if matches!(phase, Phase::Evicted) {
            "Failed"
        } else {
            "Running"
        };
        read(json!({"metadata": metadata,
            "status": {"phase": state, "conditions": [{"type": "Ready", "status": ready}]}}))
    }

    fn new_pod() -> Vec<Pod> {
        vec![pod("omz-chat-new-a", "new", Phase::Ready)]
    }

    fn slice(pods: &[(&str, bool)]) -> Vec<EndpointSlice> {
        let endpoints: Vec<Value> = pods
            .iter()
            .map(|(name, ready)| {
                json!({"conditions": {"ready": ready}, "targetRef": {"kind": "Pod", "name": name}})
            })
            .collect();
        vec![read(json!({"endpoints": endpoints}))]
    }

    fn served() -> Vec<EndpointSlice> {
        slice(&[("omz-chat-new-a", true)])
    }

    fn done_at_new_pod() -> Rollout {
        Rollout::Done {
            pod: "omz-chat-new-a".into(),
        }
    }

    fn assert_waits(rollout: &Rollout, why: &str) {
        assert!(
            matches!(rollout, Rollout::Waiting(text) if text.contains(why)),
            "expected waiting on {why:?}, got {rollout:?}"
        );
    }

    #[test]
    fn done_once_the_new_pod_alone_is_ready_and_served() {
        let served = served();
        assert_eq!(
            state(Some(&done()), &sets(), &new_pod(), Some(&served)),
            done_at_new_pod()
        );
        // Without a Service there are no endpoints to check.
        assert_eq!(
            state(Some(&done()), &sets(), &new_pod(), None),
            done_at_new_pod()
        );
        // An evicted pod of the old revision does not hold the rollout up.
        let pods = [
            pod("omz-chat-old-b", "old", Phase::Evicted),
            pod("omz-chat-new-a", "new", Phase::Ready),
        ];
        assert_eq!(
            state(Some(&done()), &sets(), &pods, Some(&served)),
            done_at_new_pod()
        );
    }

    #[test]
    fn the_deployment_status_must_show_the_new_generation_rolled_out() {
        let served = served();
        // The old pod still answers while the controller has not taken the new template in.
        let old = [pod("omz-chat-old-a", "old", Phase::Ready)];
        let unseen = deployment(1, [1, 1, 1, 1]);
        assert_waits(
            &state(Some(&unseen), &sets(), &old, Some(&served)),
            "generation 2",
        );
        for (counts, why) in [
            ([1, 0, 1, 1], "0 of 1 pods updated"),
            ([1, 1, 0, 0], "0 of 1 pods ready"),
            ([1, 1, 1, 0], "0 of 1 pods available"),
            ([2, 1, 1, 1], "old one"),
        ] {
            let found = deployment(2, counts);
            assert_waits(
                &state(Some(&found), &sets(), &new_pod(), Some(&served)),
                why,
            );
        }
        assert_waits(&state(None, &[], &[], None), "does not exist");
        let mut stopped = deployment(2, [0, 0, 0, 0]);
        stopped.spec.replicas = Some(0);
        assert_waits(&state(Some(&stopped), &[], &[], None), "scaled to zero");
    }

    #[test]
    fn old_or_unready_pods_hold_the_rollout() {
        let served = served();
        let terminating = [
            pod("omz-chat-old-a", "old", Phase::Terminating),
            pod("omz-chat-new-a", "new", Phase::Ready),
        ];
        let found = done();
        assert_waits(
            &state(Some(&found), &sets(), &terminating, Some(&served)),
            "omz-chat-old-a is terminating",
        );
        let old = [pod("omz-chat-old-a", "old", Phase::Ready)];
        assert_waits(
            &state(Some(&found), &sets(), &old, Some(&served)),
            "old pod omz-chat-old-a",
        );
        let starting = [pod("omz-chat-new-a", "new", Phase::Starting)];
        assert_waits(
            &state(Some(&found), &sets(), &starting, Some(&served)),
            "not ready",
        );
        assert_waits(&state(Some(&found), &sets(), &[], Some(&served)), "no pod");
        assert_waits(
            &state(Some(&found), &sets()[..1], &new_pod(), Some(&served)),
            "revision 2",
        );
    }

    #[test]
    fn the_service_must_send_to_the_new_pod_only() {
        let found = done();
        let stale = slice(&[("omz-chat-old-a", false), ("omz-chat-new-a", true)]);
        assert_waits(
            &state(Some(&found), &sets(), &new_pod(), Some(&stale)),
            "still sends to old pod omz-chat-old-a",
        );
        assert_waits(
            &state(Some(&found), &sets(), &new_pod(), Some(&[])),
            "does not send",
        );
        let unserved = slice(&[("omz-chat-new-a", false)]);
        assert_waits(
            &state(Some(&found), &sets(), &new_pod(), Some(&unserved)),
            "does not send",
        );
    }
}
