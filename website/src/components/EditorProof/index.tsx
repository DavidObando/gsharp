import type {ReactNode} from 'react';
import useBaseUrl from '@docusaurus/useBaseUrl';
import capture from '@site/static/img/trail-editor-0.5.767.json';

export default function EditorProof(): ReactNode {
  const completion = useBaseUrl('/img/trail-completion-0.5.767.png');
  const output = useBaseUrl('/img/trail-output-0.5.767.png');
  return (
    <div className="gs-editor-proof">
      <figure>
        <a href={completion} target="_blank" rel="noopener noreferrer">
          <img
            src={completion}
            width="1440"
            height="1000"
            loading="lazy"
            alt="Open full-size capture: Trail's G# source in Visual Studio Code with .NET Path method completion open."
          />
        </a>
        <figcaption>
          Captured in {capture.editor} with {capture.extension}, G# SDK {capture.applicationSdk},
          and {capture.sdk}.
        </figcaption>
      </figure>
      <details>
        <summary>See Trail running in the VS Code terminal</summary>
        <figure>
          <a href={output} target="_blank" rel="noopener noreferrer">
            <img
              src={output}
              width="1440"
              height="1000"
              loading="lazy"
              alt="Open full-size capture: Trail running in the VS Code terminal and producing its JSON inventory for the bundled text files."
            />
          </a>
          <figcaption>
            Terminal output from <code>dotnet run --no-build -- demo .txt</code> with G# SDK{' '}
            {capture.applicationSdk}.
          </figcaption>
        </figure>
      </details>
    </div>
  );
}
