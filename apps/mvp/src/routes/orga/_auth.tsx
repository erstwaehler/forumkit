import { createFileRoute, Outlet, useRouteContext } from '@tanstack/react-router';
import { getOrgaSession } from '../../functions/orga.functions';
import { must } from '../../lib/actions';

/** Every organizer page requires a Better Auth session; checked on the server. */
export const Route = createFileRoute('/orga/_auth')({
  beforeLoad: async () => ({ session: must(await getOrgaSession(), '/orga/anmelden') }),
  component: Outlet,
});

export function useOrgaSession() {
  return useRouteContext({ from: '/orga/_auth' }).session;
}
