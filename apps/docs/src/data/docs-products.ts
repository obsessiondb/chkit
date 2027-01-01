export const DOCS_PRODUCTS = {
	schema: { label: 'Schema Management', href: '/getting-started/' },
	ingestion: { label: 'Sync (beta)', href: '/sync/' },
} as const;

export type DocsProduct = keyof typeof DOCS_PRODUCTS;

export function getDocsProduct(slug: string): DocsProduct {
	const path = slug.replace(/^\/+|\/+$/g, '').replace(/\.md$/, '');
	return ['sync', 'ingestion', 'api-sync', 'integrations'].some(
		(prefix) => path === prefix || path.startsWith(`${prefix}/`),
	) || ['cli/sync', 'cli/add', 'cli/registry', 'plugins/sync'].includes(path)
		? 'ingestion'
		: 'schema';
}
