# Single-image startup drill

Use an isolated PostgreSQL 17 database called `tasks`. Run these commands from the repository root with Node 24 on Linux. Keep the temporary project outside the repository. A compatible Linux build host supplies dependencies for the container.

```sh
demo=$(mktemp -d)
cp -R docs/examples/backend/. "$demo/"
corepack yarn pack --out "$demo/migrate.tgz"
cd "$demo"
npm install
export DATABASE_URL='postgres://postgres:demo@127.0.0.1:35492/tasks'
export EXPECTED_DATABASE=tasks
./node_modules/.bin/tgm generate
./node_modules/.bin/tgm plan --pending --out review.json
./node_modules/.bin/tgm verify --target podman --plan review.json
```

Review the generated SQL, digest, target and compatibility with old writers. Only approve additive changes. Supply the approved digest from a protected deployment setting as `APPROVED_PLAN`. Set `ACCEPT_RISK` to the approved digest separately if review is required. A review-required exit from plan produces a review file. Investigate other failures before continuing. Retain the lockfile and use npm ci on repeat builds.

```sh
FRAMEWORK=nest node server.mjs
# In a second terminal check readiness, then stop the server before switching frameworks.
curl --fail http://localhost:3000/ready
# FRAMEWORK also accepts fastify and express.
podman build -t localhost/tgm-local-92:a .
```

For a local kind cluster, load the image into every node. Create the Secret `tgm-database` with key `url` pointing to the in-cluster database. Replace the digest placeholder in deployment.yaml with the approved value. Apply only to the disposable test context.

```sh
kubectl apply -f deployment.yaml
kubectl rollout status deployment/tgm-backend --timeout=90s
kubectl logs -l app=tgm-backend
kubectl set env deployment/tgm-backend APPROVED_PLAN=bad
kubectl get pods
```

Both original replicas should stay ready and the new pod must fail before listening. Add `memo = prop.str(80).nullable();` to Task. Generate a second checkpoint, archive both previous review files outside the build context and regenerate review.json plus its verified file. Review and pin its digest. Build and load tag b. In one manifest update the image, both approval variables where required and FRAMEWORK to fastify. Reapply and wait for two ready replicas. Repeat with nest without changing the database. Query `select id,failed from _migrations order by id` and expect two successful rows. No init container or migration-only image is needed.

The demonstration trusts the reviewed image and uses the database name as a minimal identity check. For production also verify an environment-specific sentinel, use least-privileged credentials and configure signed approvals. Keep contract migrations separate until old writers have retired. Reverting a Deployment never undoes committed DDL.

## Short-lived DDL credentials

The default MODE=startup migrates before listening. To keep DDL credentials out of the serving process, use the same image twice with separate secrets.

1. Run MODE=init with the short-lived migration login. Wait for exit code zero. It never starts an HTTP listener.
2. Run MODE=serve with a different DATABASE_URL for the application login. Grant only schema usage, read access to the migration history and the necessary application DML. This login must have no CREATE on public and must not own the managed objects. Do not mount the migration secret. The example checks database identity, schema CREATE permission and migration history before listening.
3. In a disposable database, verify that CREATE TABLE fails with the application credentials and that GET /ready still returns ok. Repeat with a pending migration and confirm the application refuses to start. The example checks a single schema. Audit inherited roles and object-level permissions separately.
