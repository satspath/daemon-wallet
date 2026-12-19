import { useContext, useEffect, useState } from 'react'
import { OperatorContext } from '../../providers/operator'
import { operatorErrorText } from '../../lib/operator'
import Header from './Header'
import Table, { TableData } from '../../components/Table'
import Padded from '../../components/Padded'
import Content from '../../components/Content'
import { gitCommit } from '../../_gitCommit'
import { localizedDelta } from '../../lib/format'
import FlexCol from '../../components/FlexCol'
import ErrorMessage from '../../components/Error'
import BrandMark from '../../components/BrandMark'
import { ConfigContext } from '@/providers/config'
import { useTranslation } from '../../providers/language'
import '../sections.css'

export default function About() {
  const { operatorInfo } = useContext(OperatorContext)
  const { config } = useContext(ConfigContext)
  const { t } = useTranslation()

  const [error, setError] = useState(false)

  useEffect(() => {
    setError(operatorInfo.unreachable)
  }, [operatorInfo.unreachable])

  const data: TableData = [
    [t('settings.operatorUrl'), operatorInfo.url],
    [t('settings.operatorPubkey'), operatorInfo.signerPubkey],
    [t('settings.forfeitAddress'), operatorInfo.forfeitAddress],
    [t('common.network'), operatorInfo.network],
    [t('settings.dust'), `${operatorInfo.dust} sats`],
    [t('settings.sessionDuration'), localizedDelta(Number(operatorInfo.sessionDuration), t)],
    [t('settings.boardingExitDelay'), localizedDelta(Number(operatorInfo.boardingExitDelay), t)],
    [t('settings.unilateralExitDelay'), localizedDelta(Number(operatorInfo.unilateralExitDelay), t)],
    [t('settings.walletMode'), config.walletMode],
    [t('settings.gitCommitHash'), gitCommit],
  ]

  return (
    <>
      <Header text={t('settings.about')} back />
      <Content>
        <Padded>
          <FlexCol gap='1.5rem' className='settings-page sp-settings'>
            <div className='sp-colophon'>
              <BrandMark size={44} variant='auto' alt='Daemon Wallet' />
              <div className='min-w-0 flex-1'>
                <div className='flex items-center gap-2'>
                  <p className='font-sans text-lg font-semibold leading-tight tracking-[-0.02em] text-fg'>
                    Daemon Wallet
                  </p>
                  <span className='sp-signal-dot' aria-hidden='true' />
                </div>
                <p className='sp-eyebrow mt-1'>SatsPath</p>
                <p className='mt-1.5 text-xs leading-snug text-[var(--sp-muted)]'>Built on the Arkade protocol.</p>
              </div>
            </div>
            <ErrorMessage
              error={error}
              text={operatorErrorText(operatorInfo, t('init.operatorUnreachable'), t('errors.outdatedWallet'))}
            />
            <Table data={data} variant='receipt' />
          </FlexCol>
        </Padded>
      </Content>
    </>
  )
}
