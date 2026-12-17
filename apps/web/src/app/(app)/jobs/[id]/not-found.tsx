import { Link } from '../../../../components/ui/Link.ts';

/** `/jobs/:id` for an id that is no job (or no longer one): a 404 inside the app's shell. */
export default function JobNotFound() {
  return (
    <>
      <h1 className="mb-2 font-semibold">Job not found</h1>
      <p>
        No such job. A check that finds nothing new leaves no job, so a job that was only that check is gone. <Link href="/jobs">All jobs</Link>
      </p>
    </>
  );
}
