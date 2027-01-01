export const onRequest: PagesFunction<{ ASSETS: Fetcher }> = async (context) => {
	const url = new URL(context.request.url);
	if (/^\/api-sync\/attio(?:\/|\.md)?$/.test(url.pathname)) {
		url.pathname = url.pathname.endsWith('.md') ? '/integrations/attio.md' : '/integrations/attio/';
		return Response.redirect(url.toString(), 301);
	}

	const syncReference = url.pathname.match(/^\/(cli|plugins)\/ingest(?:\/|\.md)?$/);
	if (syncReference) {
		const suffix = url.pathname.endsWith('.md') ? '.md' : '/';
		url.pathname = `/${syncReference[1]}/sync${suffix}`;
		return Response.redirect(url.toString(), 301);
	}

	// Must run before the general /ingestion rule below.
	if (/^\/ingestion(?:\/cli)?(?:\/|\.md)?$/.test(url.pathname)) {
		url.pathname = url.pathname.replace(/^\/ingestion/, '/sync');
		return Response.redirect(url.toString(), 301);
	}

	const moved = url.pathname.match(/^\/ingestion(\/.*|\.md)?$/);
	if (moved) {
		url.pathname = `/api-sync${moved[1] ?? '/'}`;
		return Response.redirect(url.toString(), 301);
	}

	async function serveRaw(slug: string): Promise<Response | null> {
		const assetUrl = new URL(`/_raw/${slug}.md`, url.origin);
		const asset = await context.env.ASSETS.fetch(assetUrl.toString());
		if (!asset.ok) return null;
		return new Response(asset.body, {
			status: 200,
			headers: {
				'Content-Type': 'text/markdown; charset=utf-8',
				'Vary': 'Accept',
			},
		});
	}

	if (url.pathname.endsWith('.md') && !url.pathname.startsWith('/_raw/')) {
		const slug = url.pathname.replace(/^\//, '').replace(/\.md$/, '');
		const raw = await serveRaw(slug);
		if (raw) return raw;
	}

	// Ignore Accept: */* so browsers get HTML.
	const accept = context.request.headers.get('Accept') ?? '';
	if (accept.includes('text/markdown') && !accept.startsWith('*/*')) {
		const slug = (url.pathname.replace(/\/$/, '') || '/index').replace(/^\//, '');
		const raw = await serveRaw(slug);
		if (raw) return raw;
	}

	const response = await context.next();
	const patched = new Response(response.body, response);
	patched.headers.set('Vary', 'Accept');
	return patched;
};
