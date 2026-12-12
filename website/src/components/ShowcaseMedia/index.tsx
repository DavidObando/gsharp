import styles from './styles.module.css';

export function Screenshot({
  repository, revision, path, width, height, alt, credit, license,
}: {
  repository: string;
  revision: string;
  path: string;
  width: number;
  height: number;
  alt: string;
  credit: string;
  license: string;
}) {
  const source = `https://github.com/${repository}/blob/${revision}`;
  const image = `https://raw.githubusercontent.com/${repository}/${revision}/${path}`;
  return (
    <figure className={styles.media}>
      <a href={image} aria-label={`Open full-size screenshot: ${alt}`}>
        <img src={image} width={width} height={height} alt={alt} loading="lazy"
          decoding="async" referrerPolicy="no-referrer" />
      </a>
      <figcaption>
        {credit}. <a href={`${source}/${path}`}>Image source</a>;{' '}
        <a href={`${source}/LICENSE`}>{license} license</a>.
        {' '}Served unmodified from the project repository; checked December 12, 2026.
      </figcaption>
    </figure>
  );
}

export function ProjectDiagram({steps, caption}: {
  steps: [string, string, string];
  caption: string;
}) {
  return (
    <figure className={styles.media}>
      <div className={styles.diagram} role="img" aria-label={steps.join(', then ')}>
        {steps.map((step) => <span className={styles.step} key={step}>{step}</span>)}
      </div>
      <figcaption>Editorial diagram (not a screenshot): {caption}</figcaption>
    </figure>
  );
}
