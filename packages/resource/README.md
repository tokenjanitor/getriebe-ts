# Resource and task assignment

This package decides whether an active actor can see, claim, release or
complete an offered task. The embedding provides the actor's current roles
and the task's assignment and lifecycle. An administrator can release a claim
and must hold the eligible role to complete a task as its assignee.

The standard server reads and applies these decisions inside a persistence
transaction. Assignment, workflow progression and the related history become
visible on commit. The workflow owns activity identity and waiting state.
The Resource contract can be reused with other workflow or session
implementations.
