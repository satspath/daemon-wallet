import { useContext, useEffect, useMemo, useRef, useState } from 'react'
import { Check, ChevronDown, ChevronUp, Copy, ExternalLink } from 'lucide-react'
import { useVirtualizer } from '@tanstack/react-virtual'
import {
  Contract,
  encodeArkContract,
  signerSetFromInfo,
  classifyAgainstSignerSet,
  type SignerSet,
  type SignerStatus,
  type NetworkName,
} from '@arkade-os/sdk'
import { bech32m, hex } from '@scure/base'
import Header from './Header'
import Content from '../../components/Content'
import Padded from '../../components/Padded'
import FlexCol from '../../components/FlexCol'
import FlexRow from '../../components/FlexRow'
import { TextSecondary } from '../../components/Text'
import LoadingLogo from '../../components/LoadingLogo'
import '../sections.css'
import { WalletContext } from '../../providers/wallet'
import { OperatorContext } from '../../providers/operator'
import { isUnixTimestamp, localizedAgo, prettyDate, prettyLongText } from '../../lib/format'
import { getVmempoolURL, getWebExplorerURL } from '../../lib/explorers'
import { isBTCAddress } from '../../lib/address'
import { useCopyToClipboard } from '../../hooks/useCopyToClipboard'
import { hapticSubtle } from '../../lib/haptics'
import { consoleError } from '../../lib/logs'
import { useTranslation } from '../../providers/language'

// A boarding contract lives on-chain, so its `script` is a P2TR scriptPubKey
// (OP_1 PUSH32 <x-only output key> = `5120<64 hex>`). Re-encode that witness
// program as a bech32m address with the chain HRP so the row shows a Bitcoin
// Taproot address (bc1p/tb1p/bcrt1p) instead of the Arkade encoding.
function onchainTaprootAddress(script: string, network: string): string | null {
  if (!/^5120[0-9a-f]{64}$/i.test(script)) return null
  try {
    const program = hex.decode(script.slice(4))
    const hrp = network === 'bitcoin' ? 'bc' : network === 'regtest' ? 'bcrt' : 'tb'
    return bech32m.encode(hrp, [1, ...bech32m.toWords(program)])
  } catch {
    return null
  }
}

function displayAddress(contract: Contract, network: string): string {
  if (contract.type === 'boarding') return onchainTaprootAddress(contract.script, network) ?? contract.address
  return contract.address
}

// Block-explorer link for an address: the Arkade explorer for ark addresses,
// the on-chain (mempool) explorer for boarding Bitcoin Taproot addresses.
function explorerUrl(address: string, network: string): string {
  const net = network as NetworkName
  const base = isBTCAddress(address) ? getWebExplorerURL(net) : getVmempoolURL(net)
  return base ? `${base}/address/${address}` : ''
}

// Classifies a contract's server signer against the operator's advertised
// signer set, so the list can flag contracts still locked to a deprecated
// signer (and whether their cooperative-migration cutoff has already passed).
function contractSignerStatus(contract: Contract, signerSet: SignerSet | null): SignerStatus | null {
  if (!signerSet) return null
  const serverPubKey = contract.params?.serverPubKey
  if (!serverPubKey) return null
  try {
    return classifyAgainstSignerSet(serverPubKey, signerSet).status
  } catch {
    return null
  }
}

// Pre-computed view model for one contract: display address, explorer link,
// encoded params, signer status, and a lowercased haystack for the search box.
interface ContractView {
  contract: Contract
  address: string
  explorer: string
  encoded: string
  status: SignerStatus | null
  search: string
}

function CopyRow({ label, value, link }: { label: string; value: string; link?: string }) {
  const [copied, setCopied] = useState(false)
  const timerRef = useRef<ReturnType<typeof setTimeout>>()
  const copyToClipboard = useCopyToClipboard()

  useEffect(() => () => clearTimeout(timerRef.current), [])

  const handleCopy = async () => {
    hapticSubtle()
    const copied = await copyToClipboard(value)
    if (!copied) return
    setCopied(true)
    clearTimeout(timerRef.current)
    timerRef.current = setTimeout(() => setCopied(false), 2000)
  }

  return (
    <FlexRow between onClick={handleCopy}>
      <FlexCol gap='0.125rem'>
        <span className='sp-eyebrow'>{label}</span>
        <span className='sp-mono-data text-xs text-foreground'>{prettyLongText(value)}</span>
      </FlexCol>
      <FlexRow end gap='0.375rem'>
        {link ? (
          <span
            className='sp-btn-icon sp-btn-icon--sm sp-btn-icon--muted'
            onClick={(e) => {
              e.stopPropagation()
              window.open(link, '_blank', 'noreferrer')
            }}
          >
            <ExternalLink size={13} strokeWidth={1.75} aria-hidden='true' />
          </span>
        ) : null}
        <span className='sp-btn-icon sp-btn-icon--sm sp-btn-icon--muted'>
          {copied ? (
            <Check size={13} strokeWidth={2} aria-hidden='true' />
          ) : (
            <Copy size={13} strokeWidth={1.75} aria-hidden='true' />
          )}
        </span>
      </FlexRow>
    </FlexRow>
  )
}

function DeprecatedSignerBadge({ status }: { status: SignerStatus | null }) {
  const { t } = useTranslation()
  if (status === 'EXPIRED')
    return <span className='sp-status-tag sp-status-tag--danger'>{t('contracts.deprecatedSignerCutoff')}</span>
  if (status === 'MIGRATABLE' || status === 'DUE_NOW')
    return <span className='sp-status-tag sp-status-tag--warn'>{t('contracts.deprecatedSigner')}</span>
  return null
}

function PastRefundLocktimeBadge({ refundLocktime }: { refundLocktime: number }) {
  const { t } = useTranslation()
  if (isUnixTimestamp(refundLocktime) && Date.now() > refundLocktime * 1000)
    return <span className='sp-status-tag sp-status-tag--warn'>{t('contracts.pastRefundLocktime')}</span>
  return null
}

function Chip({ label, active, onClick }: { label: string; active: boolean; onClick: () => void }) {
  return (
    <button
      type='button'
      onClick={onClick}
      className={`sp-btn-compact sp-btn-compact--sm${active ? ' sp-btn-compact--active' : ''}`}
      aria-pressed={active}
    >
      {label}
    </button>
  )
}

function ContractCard({ item, open, onToggle }: { item: ContractView; open: boolean; onToggle: () => void }) {
  const { contract, address, explorer, encoded, status } = item
  const { language, t } = useTranslation()

  const raw = parseInt(contract.params?.refundLocktime ?? '')
  const refundLocktime = isNaN(raw) ? 0 : raw

  return (
    <div className='sp-ledger-card'>
      <FlexCol gap={open ? '0.625rem' : '0'}>
        {/* Compact, tappable summary — expands to the full address/script/parameters. */}
        <FlexRow between onClick={onToggle}>
          <FlexCol gap='0.375rem'>
            <span className='font-sans text-sm font-medium text-foreground'>{contract.label || contract.type}</span>
            <span className='sp-mono-data text-xs text-[var(--sp-muted)]'>{prettyLongText(address)}</span>
            <DeprecatedSignerBadge status={status} />
            <PastRefundLocktimeBadge refundLocktime={refundLocktime} />
          </FlexCol>
          <FlexRow gap='0.5rem'>
            <FlexCol gap='0.25rem' end>
              <span className={`sp-status-tag${contract.state === 'active' ? ' sp-status-tag--green' : ''}`}>
                {contract.state}
              </span>
              <span className='sp-mono-data text-[11px] text-[var(--sp-muted)]'>
                {contract.createdAt ? localizedAgo(contract.createdAt, t) : t('common.unknown')}
              </span>
            </FlexCol>
            <span className='text-[var(--sp-muted)]' aria-hidden='true'>
              {open ? <ChevronUp size={16} strokeWidth={1.75} /> : <ChevronDown size={16} strokeWidth={1.75} />}
            </span>
          </FlexRow>
        </FlexRow>
        {open ? (
          <FlexCol gap='0.625rem' className='border-t border-[var(--sp-rule)] pt-2.5'>
            <CopyRow label={t('common.address')} value={address} link={explorer || undefined} />
            <CopyRow label={t('contracts.script')} value={contract.script} />
            {isUnixTimestamp(refundLocktime) ? (
              <CopyRow label={t('contracts.refundLocktime')} value={prettyDate(refundLocktime, language)} />
            ) : null}
            {encoded ? <CopyRow label={t('contracts.parameters')} value={encoded} /> : null}
          </FlexCol>
        ) : null}
      </FlexCol>
    </div>
  )
}

export default function Contracts() {
  const { svcWallet } = useContext(WalletContext)
  const { operatorInfo } = useContext(OperatorContext)
  const { t } = useTranslation()
  const [contracts, setContracts] = useState<Contract[]>([])
  const [loading, setLoading] = useState(true)
  const [tab, setTab] = useState('Active')
  const [typeFilter, setTypeFilter] = useState('all')
  const [query, setQuery] = useState('')
  const [openSet, setOpenSet] = useState<Set<string>>(new Set())
  const parentRef = useRef<HTMLDivElement>(null)

  const network = operatorInfo?.network ?? ''

  // Build the operator's signer set once; each card classifies against it.
  // Guard the empty/unreachable default — signerSetFromInfo throws on a blank
  // signer pubkey.
  const signerSet = useMemo<SignerSet | null>(() => {
    if (!operatorInfo?.signerPubkey) return null
    try {
      return signerSetFromInfo(operatorInfo)
    } catch {
      return null
    }
  }, [operatorInfo])

  useEffect(() => {
    if (!svcWallet) return
    const fetchContracts = async () => {
      try {
        const cm = await svcWallet.getContractManager()
        const data = await cm.getContracts()
        setContracts(
          data
            .slice()
            .sort((a, b) =>
              a.state === b.state ? (b.createdAt ?? 0) - (a.createdAt ?? 0) : a.state === 'active' ? -1 : 1,
            ),
        )
      } catch (err) {
        consoleError(err)
      } finally {
        setLoading(false)
      }
    }
    fetchContracts()
  }, [svcWallet])

  // Enrich once per data/signer change: display address, explorer link, encoded
  // params, signer status, and a search haystack.
  const views = useMemo<ContractView[]>(
    () =>
      contracts.map((contract) => {
        let encoded = ''
        try {
          encoded = encodeArkContract(contract)
        } catch {
          encoded = ''
        }
        const address = displayAddress(contract, network)
        const status = contractSignerStatus(contract, signerSet)
        const search = [contract.type, contract.label, address, contract.address, contract.script, encoded]
          .filter(Boolean)
          .join(' ')
          .toLowerCase()
        return { contract, address, explorer: explorerUrl(address, network), encoded, status, search }
      }),
    [contracts, network, signerSet],
  )

  const types = useMemo(() => ['all', ...Array.from(new Set(contracts.map((c) => c.type)))], [contracts])

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase()
    return views
      .filter((v) => {
        const active = v.contract.state === 'active'
        if (tab === 'Active' ? !active : active) return false
        if (typeFilter !== 'all' && v.contract.type !== typeFilter) return false
        if (q && !v.search.includes(q)) return false
        return true
      })
      .sort((a, b) => (b.contract.createdAt ?? 0) - (a.contract.createdAt ?? 0))
  }, [views, tab, typeFilter, query])

  // Virtualize the list so it stays smooth with many contracts. Row heights vary
  // (collapsed vs expanded, optional badge) so heights are measured dynamically;
  // open state lives here, keyed by address, to survive rows scrolling out.
  const virtualizer = useVirtualizer({
    count: filtered.length,
    getScrollElement: () => parentRef.current,
    estimateSize: () => 84,
    overscan: 8,
    // Key by script: it's the contract primary key. address can collide across
    // contracts (e.g. boarding), which would expand/scroll them together.
    getItemKey: (i) => filtered[i].contract.script,
  })

  const toggleOpen = (key: string) =>
    setOpenSet((prev) => {
      const next = new Set(prev)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })

  if (!svcWallet || loading) return <LoadingLogo text={t('common.loading')} />

  return (
    <>
      <Header text={t('settings.contracts')} back />
      <Content noRefresh noFade>
        <Padded>
          <div
            className='settings-page sp-settings'
            style={{
              display: 'flex',
              flexDirection: 'column',
              alignItems: 'stretch',
              gap: '0.875rem',
              height: '100%',
              width: '100%',
            }}
          >
            {/* Compact filter bar: a short search input + one chip row (status, type, count). */}
            <input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={t('contracts.searchPlaceholder')}
              spellCheck={false}
              className='w-full rounded-[10px] border border-[var(--sp-rule-strong)] bg-[var(--sp-surface)] px-3 py-2.5 font-mono text-sm text-foreground outline-none focus-visible:outline-2 focus-visible:outline-[var(--brand-focus)]'
            />
            <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '0.375rem' }}>
              <Chip label={t('contracts.active')} active={tab === 'Active'} onClick={() => setTab('Active')} />
              <Chip label={t('contracts.inactive')} active={tab === 'Inactive'} onClick={() => setTab('Inactive')} />
              {types.length > 2 ? (
                <>
                  <div style={{ width: 1, height: 18, background: 'var(--sp-rule)', margin: '0 0.15rem' }} />
                  {types.map((t) => (
                    <Chip key={t} label={t} active={typeFilter === t} onClick={() => setTypeFilter(t)} />
                  ))}
                </>
              ) : null}
              <span className='sp-eyebrow'>{`· ${filtered.length}`}</span>
            </div>
            {filtered.length === 0 ? (
              <TextSecondary>{t('contracts.noContracts')}</TextSecondary>
            ) : (
              <div ref={parentRef} className='hide-scrollbar' style={{ flex: 1, minHeight: 0, overflowY: 'auto' }}>
                <div style={{ height: `${virtualizer.getTotalSize()}px`, position: 'relative', width: '100%' }}>
                  {virtualizer.getVirtualItems().map((vi) => {
                    const item = filtered[vi.index]
                    return (
                      <div
                        key={vi.key}
                        data-index={vi.index}
                        ref={virtualizer.measureElement}
                        style={{
                          position: 'absolute',
                          top: 0,
                          left: 0,
                          width: '100%',
                          transform: `translateY(${vi.start}px)`,
                          paddingBottom: '0.5rem',
                        }}
                      >
                        <ContractCard
                          item={item}
                          open={openSet.has(item.contract.script)}
                          onToggle={() => toggleOpen(item.contract.script)}
                        />
                      </div>
                    )
                  })}
                </div>
              </div>
            )}
          </div>
        </Padded>
      </Content>
    </>
  )
}
