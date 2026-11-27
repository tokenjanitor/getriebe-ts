# Resource and task assignment

This package decides whether an active actor can see, claim, release or
complete an offered task. The embedding provides the actor's current roles
and the task's assignment and lifecycle. A task can be offered to a role,
assigned to an individual, or assigned to an individual who must also have a
role. Administrators can release role-pool claims, but personal assignments
cannot be released or claimed. Completion requires the assigned individual
and any modeled role.

The standard server reads and applies these decisions inside a persistence
transaction. Assignment, workflow progression and the related history become
visible on commit. The workflow owns activity identity and waiting state.
The Resource contract can be reused with other workflow or session
implementations.
