import type { AliasControlError } from '../../lib/aliasControl'
import type { RouteError } from '../../lib/externalAlias'

type T = (key: string, params?: Record<string, string | number>) => string

// Literal keys so the i18n integrity test can see every message in use.
export const routeErrorText = (code: RouteError, t: T): string => {
  switch (code) {
    case 'empty':
      return t('ownAlias.errEmpty')
    case 'invalid_address':
      return t('ownAlias.errInvalidAddress')
    case 'descriptor_needed':
      return t('ownAlias.errDescriptorNeeded')
    case 'invalid_descriptor':
      return t('ownAlias.errInvalidDescriptor')
    case 'checksum':
      return t('bip353.errChecksum')
    case 'private_key':
      return t('bip353.errPrivateKey')
    case 'unsupported_network':
      return t('ownAlias.errUnsupportedNetwork')
    case 'invalid_lightning':
      return t('ownAlias.errInvalidLightning')
    case 'invalid_fallback':
      return t('ownAlias.errInvalidFallback')
    case 'invalid_ark':
      return t('ownAlias.errInvalidArk')
    case 'no_routes':
      return t('ownAlias.errNoRoutes')
  }
}

export const controlErrorText = (code: AliasControlError, t: T): string => {
  switch (code) {
    case 'unsupported':
      return t('ownAlias.errUnsupported')
    case 'preview_host':
      return t('ownAlias.errPreviewHost')
    case 'cancelled':
      return t('ownAlias.errCancelled')
    case 'device_label':
      return t('ownAlias.device_label')
    case 'device_limit':
      return t('ownAlias.device_limit')
    case 'scope_limit':
      return t('ownAlias.scope_limit')
    case 'device_duplicate':
      return t('ownAlias.device_duplicate')
    case 'taken':
      return t('ownAlias.errTaken')
    case 'founders_code':
      return t('ownAlias.errFoundersCode')
    case 'not_found':
      return t('ownAlias.errNotFound')
    case 'forbidden':
      return t('ownAlias.errForbidden')
    case 'stale_revision':
      return t('ownAlias.errStaleRevision')
    case 'invalid_routes':
      return t('ownAlias.errInvalidRoutes')
    case 'expired_challenge':
      return t('ownAlias.errExpiredChallenge')
    case 'offline':
      return t('ownAlias.errOffline')
    case 'timeout':
      return t('ownAlias.errTimeout')
    case 'provider_not_allowed':
      return t('ownAlias.errProviderNotAllowed')
    case 'lightning_unavailable':
      return t('ownAlias.errLightningUnavailable')
    case 'lightning_disabled':
      return t('ownAlias.errLightningDisabled')
    case 'rate_limited':
      return t('ownAlias.errRateLimited')
    case 'failed':
      return t('ownAlias.errFailed')
  }
}
