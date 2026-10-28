import { Link } from '../../../../components/ui/Link.ts';

/** `/jobs/:id` for an id that is no job (or no longer one): a 404 inside the app's shell. */
export default function JobNotFound() {
  return (
    <p>
      No such job. <Link href="/jobs">All jobs</Link>
    </p>
  );
}
