pub mod core {
    pub mod v1 {
        tonic::include_proto!("forumkit.core.v1");
    }
}

pub mod solver {
    pub mod v1 {
        tonic::include_proto!("forumkit.solver.v1");
    }
}

pub mod mailer {
    pub mod v1 {
        tonic::include_proto!("forumkit.mailer.v1");
    }
}
