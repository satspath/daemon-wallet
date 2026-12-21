// A local illustration. Nothing on the balance card needs a remote image request.
export default function BalanceArt() {
  return (
    <svg className='dw-btc-art' viewBox='0 0 166 180' aria-hidden='true' focusable='false'>
      <defs>
        <linearGradient id='btc-edge' x2='0.2' y2='1'>
          <stop stopColor='#ffb448' />
          <stop offset='.2' stopColor='#ffde80' />
          <stop offset='.46' stopColor='#ff9522' />
          <stop offset='.8' stopColor='#c74a12' />
          <stop offset='1' stopColor='#ff9027' />
        </linearGradient>
        <linearGradient id='btc-rim' x2='.68' y2='1'>
          <stop stopColor='#fffada' />
          <stop offset='.42' stopColor='#ffdd78' />
          <stop offset='.7' stopColor='#ffae2d' />
          <stop offset='1' stopColor='#ffdb77' />
        </linearGradient>
        <linearGradient id='btc-face' x1='.15' x2='.86' y2='.93'>
          <stop stopColor='#ffeb92' />
          <stop offset='.42' stopColor='#ffb12a' />
          <stop offset='1' stopColor='#ff7616' />
        </linearGradient>
        <linearGradient id='btc-sign' x2='.12' y2='1'>
          <stop stopColor='white' />
          <stop offset='.65' stopColor='#fff9d8' />
          <stop offset='1' stopColor='#ffe7a6' />
        </linearGradient>
        <linearGradient id='btc-shine' x1='.1' x2='.8' y2='1'>
          <stop stopColor='white' stopOpacity='.72' />
          <stop offset='1' stopColor='white' stopOpacity='0' />
        </linearGradient>
        <path
          id='btc-symbol'
          fillRule='evenodd'
          d='M-21 -26H-12V-36H-5V-26H1V-36H8V-25C25-23 26-7 17-2C31 3 27 23 8 25V35H1V25H-5V35H-12V25H-22L-20 17H-16Q-13 17 -13 14V-15Q-13 -19 -17 -19H-21ZM-3 -18V-5H3C14-5 15-18 3-18ZM-3 3V17H4C18 17 17 3 4 3Z'
        />
        <path id='btc-glint' d='M0 -10Q1 -1 9 0Q1 1 0 10Q-1 1 -9 0Q-1 -1 0 -10' fill='#fffde4' />
      </defs>
      <g className='dw-btc-float'>
        <g transform='translate(93 87) rotate(19) scale(.83 1)'>
          <circle cx='10' cy='3' r='55' fill='url(#btc-edge)' stroke='#f99b30' strokeWidth='1' />
          {Array.from({ length: 33 }, (_, i) => {
            const angle = (i - 14) * 0.092
            const x = Math.cos(angle) * 54.7
            const y = Math.sin(angle) * 54.7
            return <path key={i} d={`M${x} ${y} l10 3`} stroke='#a84315' opacity='.43' strokeWidth='1.4' />
          })}
          <circle r='55' fill='url(#btc-rim)' stroke='#ffdb76' strokeWidth='1.2' />
          <circle r='49' fill='url(#btc-face)' stroke='#e5831a' strokeWidth='1.6' />
          <circle r='46.7' fill='none' stroke='#fff0ab' strokeWidth='1.15' />
          <circle r='43.5' fill='none' stroke='#ffefad' strokeDasharray='1 4.45' strokeWidth='2' opacity='.72' />
          <use href='#btc-symbol' transform='translate(3 2.4)' fill='#d85911' />
          <use href='#btc-symbol' fill='url(#btc-sign)' stroke='#fff9d3' strokeWidth='.6' />
          <path d='M-54 7A54 54 0 0 1 28 -46Q-31 -9 -54 7Z' fill='url(#btc-shine)' />
          <path d='M-54 0A54 54 0 0 1 19 -50.5' fill='none' stroke='#fffde2' strokeWidth='2.5' strokeLinecap='round' />
        </g>
      </g>
      <use href='#btc-glint' x='40' y='36' />
      <use href='#btc-glint' transform='translate(26 53) scale(.46)' />
      <use href='#btc-glint' transform='translate(136 132) scale(.8)' />
      <use href='#btc-glint' transform='translate(114 150) scale(.44)' />
    </svg>
  )
}
