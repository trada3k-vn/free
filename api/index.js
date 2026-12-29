const { runWithFirestoreMetrics } = require('./_firestore-client');
const nfCustomersHandler = require('./nf-customers');
const nfCookiesHandler = require('./nf-cookies');
const nfCookiesImportHandler = require('./nf-cookies/import');
const nfCookiesCheckHandler = require('./nf-cookies/check');
const nfCustomerLookupHandler = require('./nf-customer-lookup');
const nfGenerateLinkHandler = require('./nf-generate-link');
const nfSupportOverloadCheckHandler = require('./nf-support-overload-check');
const nfCookieToLinkHandler = require('./nf-cookie-to-link');
const nfLanguageChangeTestHandler = require('./nf-language-change-test');
const nfTvActivateHandler = require('./nf-tv-activate');
const nftokenHandler = require('./nftoken');
const netflixCookieHandler = require('./netflix-cookie');
const getlinkSharesHandler = require('./getlink-shares');
const getlinkAdminHandler = require('./getlink-admin');
const twofaLinksHandler = require('./twofa-links');
const twofaAdminHandler = require('./twofa-admin');
const getlinkOperationsHandler = require('./getlink-operations');
const stuProxyHandler = require('./stu-proxy');
const dataHandler = require('./data');
const capcutHandler = require('./capcut');

function getRequestPath(req) {
    return String((req && req.url) || '/').split('?')[0];
}

module.exports = async function (req, res) {
    return runWithFirestoreMetrics(req, async () => {
        try {
            const requestPath = getRequestPath(req);

        if (requestPath === '/api/getlink-shares' || requestPath.startsWith('/api/getlink-shares/')) {
            return getlinkSharesHandler(req, res);
        }
        if (requestPath === '/api/getlink-operations' || requestPath.startsWith('/api/getlink-operations/')) {
            return getlinkOperationsHandler(req, res);
        }
        if (requestPath.startsWith('/api/getlink-admin')) {
            return getlinkAdminHandler(req, res);
        }
        if (requestPath === '/api/2fa-links' || requestPath.startsWith('/api/2fa-links/')) {
            return twofaLinksHandler(req, res);
        }
        if (requestPath.startsWith('/api/2fa-admin')) {
            return twofaAdminHandler(req, res);
        }
        if (requestPath.startsWith('/api/data-admin') || requestPath.startsWith('/api/data/')) {
            return dataHandler(req, res);
        }
        if (requestPath === '/api/capcut' || requestPath.startsWith('/api/capcut/')) {
            return capcutHandler(req, res);
        }

        if (
            requestPath === '/api/nf-cookies'
            || requestPath.startsWith('/api/nf-cookies/')
            || requestPath === '/api/nf-customers'
            || requestPath === '/api/nf-customer-lookup'
            || requestPath === '/api/nf-generate-link'
            || requestPath === '/api/nf-support-overload-check'
            || requestPath === '/api/nf-language-change-test'
            || requestPath === '/api/nf-tv-activate'
        ) {
            return res.status(410).json({ error: 'NF module has been disabled.' });
        }
        if (requestPath === '/api/nf-cookie-to-link') {
            return nfCookieToLinkHandler(req, res);
        }
        if (requestPath === '/api/nftoken') {
            return nftokenHandler(req, res);
        }
        if (requestPath === '/api/netflix-cookie') {
            return netflixCookieHandler(req, res);
        }
        if (
            requestPath === '/api/queue/join'
            || requestPath === '/api/queue/heartbeat'
            || requestPath.startsWith('/ads/')
            || requestPath.startsWith('/serve/')
        ) {
            return stuProxyHandler(req, res);
        }

        return res.status(404).json({ error: 'Not found' });
    } catch (error) {
        return res.status(500).json({ error: error && error.message ? error.message : 'Internal server error' });
    }
    });
};
