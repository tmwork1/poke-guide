// シーズンの表示名。DBの season('M-8')や OP.GG の season.id/label はそのまま識別子として使い、
// 画面に出す文字だけをここで「シーズン8」へ直す(「M-A」のような形はレギュレーション名なので紛らわしい)。
// DOMにも環境にも依存しないので、サーバー(Astro)とブラウザ(クライアントのDOM生成)の両方で使える。

const SEASON_ID_PATTERN = /^M-(\d+)$/i;

/** 'M-8' → 'シーズン8'。この形でない値(レギュレーション名 'M-A' など)はそのまま返す。 */
export function formatSeasonLabel(season: string): string {
	const match = SEASON_ID_PATTERN.exec(season.trim());
	return match ? `シーズン${Number(match[1])}` : season;
}
