use std::collections::HashMap;

use uuid::Uuid;

use crate::model::{OrgNode, Person};

pub(crate) fn build_org_chart(people: Vec<Person>) -> Vec<OrgNode> {
    let mut by_id: HashMap<Uuid, Person> = people
        .into_iter()
        .map(|person| (person.id, person))
        .collect();
    let mut children: HashMap<Uuid, Vec<Uuid>> = HashMap::new();
    let mut roots: Vec<Uuid> = by_id
        .values()
        .filter(|person| person.manager_id.is_none_or(|id| !by_id.contains_key(&id)))
        .map(|person| person.id)
        .collect();
    roots.sort_unstable();
    for person in by_id.values() {
        if let Some(manager_id) = person.manager_id.filter(|id| by_id.contains_key(id)) {
            children.entry(manager_id).or_default().push(person.id);
        }
    }
    for reports in children.values_mut() {
        reports.sort_unstable();
    }
    let mut chart: Vec<OrgNode> = roots
        .into_iter()
        .filter_map(|id| build_node(id, &mut by_id, &mut children))
        .collect();
    let mut cycle_roots: Vec<Uuid> = by_id.keys().copied().collect();
    cycle_roots.sort_unstable();
    chart.extend(
        cycle_roots
            .into_iter()
            .filter_map(|id| build_node(id, &mut by_id, &mut children)),
    );
    chart
}

fn build_node(
    id: Uuid,
    people: &mut HashMap<Uuid, Person>,
    children: &mut HashMap<Uuid, Vec<Uuid>>,
) -> Option<OrgNode> {
    let person = people.remove(&id)?;
    let reports = children
        .remove(&id)
        .unwrap_or_default()
        .into_iter()
        .filter_map(|child| build_node(child, people, children))
        .collect();
    Some(OrgNode { person, reports })
}
