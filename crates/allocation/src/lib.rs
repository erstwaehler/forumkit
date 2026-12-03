pub use forumkit_proto::solver::v1::{
    Assignment, ParticipantPreferences, SolveRequest, SolveResponse,
};

/// A runtime adapter can depend on this boundary without exposing identity data.
pub trait Allocator: Send + Sync {
    fn solve(&self, request: SolveRequest) -> Result<SolveResponse, AllocationError>;
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AllocationError {
    AlgorithmNotSelected,
}

#[cfg(test)]
mod tests {
    use super::{ParticipantPreferences, SolveRequest};
    use prost::Message;

    #[test]
    fn synthetic_request_round_trips_deterministically() {
        let fixture = SolveRequest {
            job_id: "fixture-job-001".to_owned(),
            participants: vec![ParticipantPreferences {
                participant_pseudonym: "pseudonym-001".to_owned(),
                preferred_discussion_ids: vec!["discussion-a".to_owned()],
            }],
            discussion_ids: vec!["discussion-a".to_owned()],
        };

        let first = fixture.encode_to_vec();
        let second = fixture.encode_to_vec();
        assert_eq!(first, second);
        assert_eq!(SolveRequest::decode(first.as_slice()).unwrap(), fixture);
    }
}
